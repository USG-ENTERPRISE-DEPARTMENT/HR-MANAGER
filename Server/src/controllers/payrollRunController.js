const { prisma } = require('../helpers/dbQueryHelper');
const asyncHandler = require('../middleware/asyncHandler');
const respond = require('../helpers/respondHelper');
const { Parser } = require('expr-eval');
const { logActivity, fromReq } = require('./auditController');
const { notifyUser, notifyUsersWithPermission, notifyUsersWithRole } = require('../helpers/notificationHelper');
const { postToGL }    = require('../helpers/glHelper');
const { findGLReference } = require('../helpers/glReferenceLookup');
const { rejectNonPayrollPosting, findPosting: findNonPayrollPosting, findRejectedPosting } = require('../helpers/glBankRejection');
const { getApiConfig } = require('./apiIntegrationController');
const _parser = new Parser({ operators: { logical: false, comparison: false, conditional: false } });

const { serialize, toDate } = require('../helpers/controllerHelpers');
const { upsertSetting, getSystemCurrency } = require('../helpers/settingsHelper');
const { Prisma } = require('@prisma/client'); // Prisma.sql / Prisma.join for portable dynamic SQL

// Tagged-template query helpers — portable (Prisma emits the right placeholders per provider).
// Call as query`SELECT ... ${value}` (values become bound parameters). Reusable SQL fragments
// are built with Prisma.sql`...` and interpolated into a tagged query.
async function query(strings, ...values) {
  return serialize(await prisma.$queryRaw(strings, ...values));
}

async function exec(strings, ...values) {
  return prisma.$executeRaw(strings, ...values);
}

/** Read an app-control toggle from the settings table. Returns `defaultOn` when never saved. */
async function readControlSetting(name, defaultOn) {
  const [row] = await query`SELECT value FROM settings WHERE name=${name} AND category='app_controls' LIMIT 1`
    .catch(() => []);
  return row ? row.value === '1' : defaultOn;
}

/** Attach `groupIds` (array of calculation-group id strings) to each payroll column from the
 *  payrollcolumn_groups junction table. Empty array = the column is universal (runs for everyone). */
async function attachColumnGroups(cols) {
  if (!cols.length) return cols;
  const rows = await query`SELECT payrollcolumn_id, group_id FROM payrollcolumn_groups`;
  const map = {};
  for (const r of rows) (map[String(r.payrollcolumn_id)] ??= []).push(String(r.group_id));
  for (const c of cols) c.groupIds = map[String(c.id)] ?? [];
  return cols;
}

/** Attach `componentNames` (linked salary component names) and `links` ([{target_column_id,operation}])
 *  to each payroll column from the junction tables, and return `compNameById` (id→name) for resolving
 *  {comp:id} tokens in formulas. Replaces the old salary_components / add_columns / sub_columns CSVs. */
async function attachColumnRefs(cols) {
  const compNameById = new Map((await query`SELECT id, name FROM salarycomponent`).map(c => [String(c.id), c.name]));
  if (!cols.length) return { compNameById };
  const compRows = await query`SELECT payrollcolumn_id, component_id FROM payrollcolumn_components`;
  const linkRows = await query`SELECT payrollcolumn_id, target_column_id, operation FROM payrollcolumn_links`;
  const compMap = {}; for (const r of compRows) (compMap[String(r.payrollcolumn_id)] ??= []).push(String(r.component_id));
  const linkMap = {}; for (const r of linkRows) (linkMap[String(r.payrollcolumn_id)] ??= []).push({ target_column_id: Number(r.target_column_id), operation: r.operation });
  for (const c of cols) {
    c.componentNames = (compMap[String(c.id)] || []).map(cid => compNameById.get(cid)).filter(Boolean);
    c.links = linkMap[String(c.id)] || [];
  }
  return { compNameById };
}

/**
 * Build each employee's salary map (`salaryByEmp[eid][COMPONENT_NAME_UPPER] = amount`) by resolving,
 * in order (later overrides earlier):
 *   1. paygrade components (employee.paygradeId → paygrade_components)
 *   2. notch components    (employee.notcheId  → notch_components, override paygrade on same component)
 *   3. per-employee exceptions (employeesalary): excluded → remove; else override/add
 *   4. notch base salary injection: notch name alias + the is_notch_linked component (Basic Salary)
 *      when not already set and not excluded.
 *   5. exception working days: component = amount × working_days / 22.
 * Null/blank amounts are skipped so calcColumn's default_value can still fire (matches old behaviour).
 * Component NAMES (uppercased) stay the keys, so calcColumn is unchanged.
 */
// Divisor for exception working-days proration: amount × days / 22.
const STANDARD_WORKING_DAYS = 22;

async function buildSalaryByEmp(empIdBigs) {
  const salaryByEmp = {};
  const [notchLinkedComp] = await query`SELECT name FROM salarycomponent WHERE is_notch_linked = TRUE LIMIT 1`;
  const notchCompKey = notchLinkedComp?.name?.toUpperCase() || null;
  if (!empIdBigs.length) return { salaryByEmp, notchLinkedComp, notchWarning: null, salaryRowsFound: 0, notchRowsFound: 0 };

  const empIn = Prisma.join(empIdBigs);
  const compNameById = new Map((await query`SELECT id, name FROM salarycomponent`).map(c => [String(c.id), c.name]));
  // Aliased to single-case names deliberately. Postgres folds unquoted identifiers, so selecting
  // `paygradeId` returns the result key `paygradeid` there but `paygradeId` on MySQL — and reading
  // the wrong one in JS yields undefined for every row, silently resolving no paygrade or notch
  // components at all (every employee's salary comes out zero while the query itself succeeds).
  const emps = await query`
    SELECT id, paygradeId AS paygrade_id, notcheId AS notch_id FROM employee WHERE id IN (${empIn})`;

  const pgIds = [...new Set(emps.map(e => e.paygrade_id).filter(v => v != null).map(String))];
  const ntIds = [...new Set(emps.map(e => e.notch_id).filter(v => v != null).map(String))];
  const pgComps = pgIds.length ? await query`SELECT paygrade_id, component_id, CONCAT(amount, '') amount FROM paygrade_components WHERE paygrade_id IN (${Prisma.join(pgIds.map(BigInt))})` : [];
  const ntComps = ntIds.length ? await query`SELECT notch_id, component_id, CONCAT(amount, '') amount FROM notch_components WHERE notch_id IN (${Prisma.join(ntIds.map(BigInt))})` : [];
  const exceptions = await query`SELECT employee, component, CONCAT(amount, '') amount, excluded, working_days FROM employeesalary WHERE employee IN (${empIn})`;
  const notchRows = await query`SELECT e.id AS employee, CONCAT(n.amount, '') amount, n.name AS notch_name FROM employee e JOIN notches n ON n.id = e.notcheId WHERE e.id IN (${empIn})`;

  const byKey = (rows, k) => { const m = {}; for (const r of rows) (m[String(r[k])] ??= []).push(r); return m; };
  const pgByGrade = byKey(pgComps, 'paygrade_id');
  const ntByNotch = byKey(ntComps, 'notch_id');
  const excByEmp  = byKey(exceptions, 'employee');
  const notchByEmp = {}; for (const r of notchRows) notchByEmp[String(Number(r.employee))] = r;

  const hasAmt = v => !(v === null || v === undefined || v === '');
  let sourceCount = 0;
  for (const emp of emps) {
    const eid = String(Number(emp.id));
    const map = {};
    const excludedKeys = new Set();
    const put = (compId, amount) => {
      const nm = compNameById.get(String(compId));
      if (!nm || !hasAmt(amount)) return;
      map[nm.toUpperCase()] = parseFloat(amount) || 0;
      sourceCount++;
    };
    // 1. paygrade   2. notch (override)
    (pgByGrade[String(emp.paygrade_id)] || []).forEach(r => put(r.component_id, r.amount));
    (ntByNotch[String(emp.notch_id)]    || []).forEach(r => put(r.component_id, r.amount));
    // 3. exceptions
    const prorate = {}; // component key -> working days, applied after the notch injection below
    (excByEmp[eid] || []).forEach(r => {
      const nm = compNameById.get(String(r.component));
      if (!nm) return;
      const key = nm.toUpperCase();
      if (r.excluded === 1 || r.excluded === true) { delete map[key]; excludedKeys.add(key); return; }
      if (hasAmt(r.amount)) { map[key] = parseFloat(r.amount) || 0; sourceCount++; }
      if (r.working_days != null && r.working_days !== '') prorate[key] = Number(r.working_days);
    });
    // 4. notch base salary injection
    const nb = notchByEmp[eid];
    const notchAliasKey = nb ? String(nb.notch_name).toUpperCase() : null;
    if (nb) {
      const amt = parseFloat(nb.amount) || 0;
      map[notchAliasKey] = amt;
      if (notchCompKey && !(notchCompKey in map) && !excludedKeys.has(notchCompKey)) map[notchCompKey] = amt;
    }
    // 5. working-days proration (exceptions only): amount × days / 22. The amount is the exception's
    //    own amount when given, otherwise the inherited paygrade/notch (or notch-linked basic) amount.
    for (const [key, days] of Object.entries(prorate)) {
      if (!(key in map) || !Number.isFinite(days)) continue;
      map[key] = roundTo2(map[key] * days / STANDARD_WORKING_DAYS);
      // Formulas may reference basic by the notch's name — keep that alias in step with the basic component.
      if (key === notchCompKey && notchAliasKey && notchAliasKey !== key) map[notchAliasKey] = map[key];
    }
    salaryByEmp[eid] = map;
  }

  const notchWarning = notchRows.length > 0 && !notchLinkedComp
    ? 'No grade-scale component is linked. Employees on the grade scale may have incorrect values. Go to Payroll Management → Components to link one.'
    : null;
  return { salaryByEmp, notchLinkedComp, notchWarning, salaryRowsFound: sourceCount, notchRowsFound: notchRows.length };
}

// ── Formula evaluator ─────────────────────────────────────────────────────────
function safeEval(formula, vars = {}) {
  let expr = String(formula || '0');
  // Substitute variable names with their numeric values (longest names first to avoid partial matches)
  Object.entries(vars)
    .sort((a, b) => b[0].length - a[0].length)
    .forEach(([name, val]) => {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      expr = expr.replace(new RegExp(`\\b${escaped}\\b`, 'gi'), String(Number(val) || 0));
    });
  try {
    const result = _parser.evaluate(expr);
    return typeof result === 'number' && isFinite(result) ? result : 0;
  } catch { return 0; }
}

function matchesBracket(item, amount) {
  const lo = item.lower_limit_condition;
  const hi = item.upper_limit_condition;
  const ll = parseFloat(item.lower_limit) || 0;
  const ul = parseFloat(item.upper_limit) || 0;
  const lowerOk = lo === 'NO_LOWER_LIMIT' ||
    (lo === 'GREATER_THAN' && amount > ll) ||
    (lo === 'GREATER_THAN_OR_EQUAL' && amount >= ll);
  const upperOk = hi === 'NO_UPPER_LIMIT' ||
    (hi === 'LESS_THAN' && amount < ul) ||
    (hi === 'LESS_THAN_OR_EQUAL' && amount <= ul);
  return lowerOk && upperOk;
}

/** Round a value to the NEAREST cent, halves away from zero — the legacy payroll's rounding
 *  (e.g. 781.54 × 1.21 = 945.6634 → 945.66). It used to round UP, which put regenerated runs a cent
 *  above the migrated ones. Number.EPSILON absorbs float noise so 1.005 rounds to 1.01, not 1.00. */
function roundTo2(n) {
  return Math.sign(n) * Math.round((Math.abs(n) + Number.EPSILON) * 100) / 100;
}

/** An employee's exempt calculation-rule ids (payrollemployees.deduction_exemptions) as strings.
 *  Stored as a JSON array (`["618","617"]`) — splitting that on commas yielded `["618"` and `"617"`,
 *  which never matched a rule id, so no exemption ever applied (over-60s were charged NASSIT).
 *  A plain comma list is still accepted. */
function parseExemptions(raw) {
  if (raw == null || raw === '') return [];
  if (Array.isArray(raw)) return raw.map(String);
  const text = String(raw).trim();
  if (text.startsWith('[')) {
    try {
      const arr = JSON.parse(text);
      if (Array.isArray(arr)) return arr.map(v => String(v).trim()).filter(Boolean);
    } catch { /* fall through to the comma form */ }
  }
  return text.replace(/[[\]"']/g, '').split(',').map(s => s.trim()).filter(Boolean);
}

// ── Calculation engine ────────────────────────────────────────────────────────
function calcColumn(col, salaryMap, allCols, savedCalcs, empId, exemptions, cache = {}, ctx = {}) {
  if (cache[col.id] !== undefined) return cache[col.id];

  // Guard against circular references: mark this column as in-progress (0)
  // so any recursive call back to this column returns 0 instead of infinitely recursing
  cache[col.id] = 0;

  // A column tied to salary component(s) only applies to employees who actually have at least one of
  // those components. If the employee has none of them, the whole column is 0 for them — its default
  // value, formula, add/subtract columns and calculation rule are all skipped. A column with NO
  // linked components stays universal (its calculation/default applies to everyone).
  // componentNames is attached per-run from the payrollcolumn_components junction.
  const compNames = col.componentNames || [];
  if (compNames.length > 0 && !compNames.some(name => salaryMap[String(name).toUpperCase()] !== undefined)) {
    cache[col.id] = 0;
    return 0;
  }

  // 1. Sum linked salary components; fall back to default_value if sum is 0
  const defaultVal = parseFloat(col.default_value || '0') || 0;
  let result = compNames.reduce((sum, name) => sum + (parseFloat(salaryMap[String(name).toUpperCase()]) || 0), 0);
  if (result === 0 && defaultVal > 0) result = defaultVal;

  // 2. Evaluate formula if present. The formula is stored in TOKEN form ({comp:id}/{col:id}); resolve
  // each token directly to a value by id — no name matching at eval time (rename-proof). Column tokens
  // use ONLY already-cached values (0 otherwise), preserving the colorder dependency rule.
  if (col.calculation_function && col.calculation_function.trim()) {
    const expr = col.calculation_function
      .replace(/\{comp:(\d+)\}/g, (_, id) => {
        const nm = ctx.compNameById ? ctx.compNameById.get(String(id)) : undefined;
        const v = nm ? salaryMap[String(nm).toUpperCase()] : undefined;
        return `(${parseFloat(v) || 0})`;
      })
      .replace(/\{col:(\d+)\}/g, (_, id) => {
        const v = cache[id];
        return `(${v !== undefined && v !== null ? (Number(v) || 0) : 0})`;
      });
    const formulaResult = safeEval(expr, {});
    if (!isNaN(formulaResult)) result = formulaResult;
  }

  // 3/4. Add / subtract linked columns (resolved by id from the payrollcolumn_links junction)
  (col.links || []).forEach(link => {
    const found = allCols.find(c => Number(c.id) === Number(link.target_column_id));
    if (found && Number(found.id) !== Number(col.id)) {
      const v = calcColumn(found, salaryMap, allCols, savedCalcs, empId, exemptions, cache, ctx);
      result += link.operation === 'subtract' ? -v : v;
    }
  });

  // 5. Apply calculation rule — only when explicitly linked via calculation_rule.
  // Auto-matching by target_name was removed: savedCalc target_name is the BASE column/component,
  // not the output column, so name-matching incorrectly applied rules to the wrong columns.
  // X (and the target's own name) in bracket formulas = the rule's TARGET base amount.
  const exemptIds = parseExemptions(exemptions);
  if (col.calculation_rule) {
    const rulesToApply = savedCalcs.filter(sc =>
      String(sc.id) === String(col.calculation_rule) &&
      !exemptIds.includes(String(sc.id)) &&
      sc.items && sc.items.length > 0
    );
    rulesToApply.forEach(sc => {
      // Resolve the base amount from the rule's declared target
      let base = result;
      if (sc.target_type === 'component' && sc.target_name) {
        const amt = parseFloat(salaryMap[sc.target_name.toUpperCase()]);
        if (!isNaN(amt)) base = amt;
      } else if (sc.target_type === 'column' && sc.target_name) {
        const tgt = allCols.find(c => c.name.toLowerCase() === sc.target_name.toLowerCase());
        if (tgt && String(tgt.id) !== String(col.id)) {
          base = cache[tgt.id] !== undefined
            ? cache[tgt.id]
            : calcColumn(tgt, salaryMap, allCols, savedCalcs, empId, exemptions, cache, ctx);
        }
      }
      const bracket = sc.items.find(item => matchesBracket(item, base));
      if (bracket) {
        // Provide X + the target's own name so formulas like "Salary Basic * 0.05" resolve
        const bracketVars = { X: base, x: base };
        if (sc.target_name) {
          bracketVars[sc.target_name] = base;
          bracketVars[sc.target_name.toUpperCase()] = base;
        }
        Object.entries(salaryMap).forEach(([k, v]) => { bracketVars[k] = v; bracketVars[k.toLowerCase()] = v; });
        allCols.forEach(c => {
          if (cache[c.id] !== undefined) { bracketVars[c.name] = cache[c.id]; bracketVars[c.name.toUpperCase()] = cache[c.id]; }
        });
        const calcResult = safeEval(bracket.value, bracketVars);
        // Saved-calculation (bracket) results round to the nearest cent, as the legacy payroll did.
        if (!isNaN(calcResult)) result = roundTo2(calcResult);
      }
    });
  }

  const final = Math.round(Math.max(0, result) * 100) / 100;
  cache[col.id] = final;
  return final;
}

// ── CRUD ──────────────────────────────────────────────────────────────────────
// ── Audit helper ──────────────────────────────────────────────────────────────
async function logAudit(runId, action, req, details = null) {
  try {
    const userId   = req.user?.id   ? BigInt(req.user.id)   : null;
    const userName = req.user?.username || null;
    await exec`
      INSERT INTO payrollrunaudit (run_id, action, user_id, user_name, details)
       VALUES (${BigInt(runId)}, ${action}, ${userId}, ${userName}, ${details ? JSON.stringify(details) : null})`;
  } catch (e) { console.error('[payroll audit]', e.message); }
}

// `status` is an @map'd enum whose values contain spaces ('Bank Pending', 'GL Failed'). A bound text
// parameter will not cast to the enum on Postgres, so the value has to be inlined as a SQL literal —
// chosen from this closed set. Never interpolate a status string into SQL directly: the safety here
// comes from the value being one of these three literals, not from escaping.
const STATUS_SQL = {
  'Bank Pending': Prisma.sql`'Bank Pending'`,
  'GL Failed':    Prisma.sql`'GL Failed'`,
  'Completed':    Prisma.sql`'Completed'`,
};

// A run whose journal has reached the general ledger is read-only here: 'Bank Pending' is sitting in
// the core banking system's approval queue and 'Completed' is settled, so editing either would leave
// the two systems disagreeing about what was paid. Mirrors isRunLocked() in Client Payroll.tsx.
//
// Deliberately excludes 'GL Failed': that journal was refused, so editing and regenerating the run is
// the intended recovery path.
const LOCKED_STATUSES = new Set(['Completed', 'Bank Pending']);
const isRunLocked = (status) => LOCKED_STATUSES.has(String(status ?? ''));

/** A run's own column list (payrollruns.columns, a JSON array of ids) as a Set, or null when unset.
 *  Like the legacy payroll's per-run list, it decides which columns the run produces — and it
 *  overrides calculation groups: the legacy run paid every listed column to everyone in the run. */
function parseRunColumns(json) {
  if (!json) return null;
  try {
    const arr = JSON.parse(json);
    return Array.isArray(arr) && arr.length ? new Set(arr.map(String)) : null;
  } catch { return null; }
}

// Reusable SELECT fragment. Built with Prisma.sql so it composes into tagged queries:
//   query`${RUNS_SELECT} WHERE pr.id = ${id}`
const RUNS_SELECT = Prisma.sql`
  SELECT pr.id, pr.name, pr.pay_frequency, pf.name AS freq_name,
         pr.date_start, pr.date_end, pr.deduction_group,
         cg.name AS group_name, pr.payment_type_id, pt.name AS type_name,
         pr.status, pr.created_at,
         pr.submitted_by, pr.approved_by, pr.approved_at, pr.rejection_reason,
         pr.document_ref, pr.payment_log, pr.finalized_at,
         -- Lower-case with underscores, so these read back identically on MySQL and Postgres (which
         -- folds unquoted identifiers) — no alias needed, unlike e.bankAccount elsewhere in this file.
         pr.bank_confirmed_at, pr.bank_confirmed_by, pr.columns,
         cs.approver_type  AS cur_approver_type,
         cs.approver_id    AS cur_approver_id,
         cs.approver_label AS cur_approver_label,
         cs.stage_name     AS cur_stage_name
  FROM   payrollruns pr
  -- current pending stage per run (lowest stage_order still Pending). Portable to MariaDB 10.4 + Postgres:
  -- join the stages to the per-run minimum pending order rather than using LATERAL (unsupported on MariaDB).
  LEFT JOIN (
    SELECT s.run_id, s.approver_type, s.approver_id, s.approver_label, s.stage_name, s.stage_order
    FROM   payrollrun_stages s
    JOIN  (SELECT run_id, MIN(stage_order) AS min_order
           FROM payrollrun_stages WHERE status = 'Pending' GROUP BY run_id) m
      ON  m.run_id = s.run_id AND m.min_order = s.stage_order
    WHERE  s.status = 'Pending'
  ) cs ON cs.run_id = pr.id
  LEFT JOIN payfrequencies     pf ON pf.id = pr.pay_frequency
  LEFT JOIN calculationgroups  cg ON cg.id = pr.deduction_group
  LEFT JOIN paymenttype        pt ON pt.id = pr.payment_type_id
`;

// GET /payroll/runs — list all payroll runs with frequency, deduction group, payment type, and approval status.
const getPayrollRuns = asyncHandler(async (_req, res) => {
  // Newest-created first, for old and new runs alike. The 211 migrated runs were inserted in one load
  // and share a single created_at, so created_at alone listed them in arbitrary order. The loader
  // inserts them in legacy-id order (= the order they were created in the old system), so `id DESC`
  // as the tie-break restores their original creation order beneath the runs created since.
  const rows = await query`${RUNS_SELECT} ORDER BY pr.created_at DESC, pr.id DESC`;
  await attachTemplateIds(rows);
  respond.ok(res, 'Payroll runs retrieved', rows);
});

// POST /payroll/runs — create a new payroll run in Draft status for a given pay frequency and date range.
/**
 * The column list a new run should start with, and where it came from, in this order:
 *   0. the report template chosen on the run form, when one is;
 *   1. the group's most recent run (by period, then id) with the SAME payment type;
 *   2. the report template set up for this payment type (group + type, then type alone) — what HR
 *      said this kind of run is made of;
 *   3. the group's most recent run of any type.
 * Step 3 used to come straight after step 1, so the first run of a new payment type (e.g. a Rent
 * Allowance run for Management) copied the group's salary run and calculated — and would have posted —
 * the whole salary. { columns: null } when nothing applies: the run then falls back to every enabled
 * column in its group.
 */
/** Every column a template shows, totals or prints, as a JSON array string — or null when it lists none.
 *  A column the report uses must be calculated. */
function templateColumnsJson(tpl) {
  const ids = [...new Set([
    ...parseTemplateColumns(tpl?.visible_columns),
    ...parseTemplateColumns(tpl?.net_columns),
    ...parseTemplateColumns(tpl?.payslip_columns),
  ])];
  return ids.length ? JSON.stringify(ids) : null;
}

// payrollruns.template_id comes from manual-migrations/20261110_payrollrun_template. Until a database has
// it, runs work exactly as before: the template is matched by payment type + group and cannot be chosen.
let runTemplateColumn = false;
async function hasRunTemplateColumn() {
  if (runTemplateColumn) return true;
  try { await query`SELECT template_id FROM payrollruns WHERE 1 = 0`; runTemplateColumn = true; }
  catch { /* not migrated yet — checked again next time */ }
  return runTemplateColumn;
}
const RUN_TEMPLATE_NOT_MIGRATED = 'Choosing a report template on a run is not set up on this database yet. Run manual-migrations/20261110_payrollrun_template on it, or leave the template on Automatic.';

// payrollruns.net_credit_account comes from manual-migrations/20261203_payrollrun_net_account. When set, the
// run's net pay is credited to that one account (e.g. a rice subsidy suspense account) instead of each
// employee's bank account. A failed check THROWS rather than reading as "not migrated": guessing wrong
// here would pay employees money meant for the suspense account.
let netAccountColumn = false;
async function hasNetAccountColumn() {
  if (netAccountColumn) return true;
  const found = await query`
    SELECT 1 AS ok FROM information_schema.columns
     WHERE table_name = 'payrollruns' AND column_name = 'net_credit_account'`;
  netAccountColumn = found.length > 0;
  return netAccountColumn;
}

/** The account the run's net pay is credited to, or null for employees' own bank accounts. */
async function readNetAccount(runId) {
  if (!(await hasNetAccountColumn())) return null;
  const [r] = await query`SELECT net_credit_account FROM payrollruns WHERE id = ${BigInt(runId)}`;
  return String(r?.net_credit_account ?? '').trim() || null;
}

/** The account sent on the run form: undefined (not sent), null (employees' accounts), the account, or { error }. */
async function chosenNetAccount(raw) {
  if (raw === undefined) return undefined;
  const acct = String(raw ?? '').replace(/\s+/g, '');
  if (!acct) return null;
  if (!/^[A-Za-z0-9-]{4,30}$/.test(acct)) return { error: 'The net pay account must be an account number (letters and digits only)' };
  if (!(await hasNetAccountColumn())) return { error: 'Crediting net pay to one account is not set up on this database yet. Run manual-migrations/20261203_payrollrun_net_account on it first.' };
  return acct;
}

/** Add `template_id` and `net_credit_account` to run rows (null when unset or not migrated). */
async function attachTemplateIds(rows) {
  const list = (Array.isArray(rows) ? rows : [rows]).filter(Boolean);
  if (!list.length) return rows;
  if (await hasNetAccountColumn()) {
    const accts = await query`SELECT id, net_credit_account FROM payrollruns WHERE id IN (${Prisma.join(list.map(r => BigInt(r.id)))})`;
    const byId = new Map(accts.map(r => [String(r.id), r.net_credit_account || null]));
    for (const r of list) r.net_credit_account = byId.get(String(r.id)) ?? null;
  }
  if (!(await hasRunTemplateColumn())) return rows;
  const found = await query`SELECT id, template_id FROM payrollruns WHERE id IN (${Prisma.join(list.map(r => BigInt(r.id)))})`;
  const m = new Map(found.map(r => [String(r.id), r.template_id != null ? String(r.template_id) : null]));
  for (const r of list) r.template_id = m.get(String(r.id)) ?? null;
  return rows;
}

/** The template id sent on the run form: undefined (not sent), null (Automatic), a valid id, or { error }. */
async function chosenTemplate(raw) {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return null;
  if (!/^\d+$/.test(String(raw))) return { error: 'Invalid report template' };
  if (!(await hasRunTemplateColumn())) return { error: RUN_TEMPLATE_NOT_MIGRATED };
  const [tpl] = await query`SELECT id FROM payslip_settings WHERE id = ${Number(raw)}`;
  return tpl ? String(tpl.id) : { error: 'That report template no longer exists — choose another' };
}

async function suggestRunColumns(deductionGroup, paymentTypeId, excludeRunId = null, templateId = null) {
  const exclude = excludeRunId ? Prisma.sql`AND id <> ${BigInt(excludeRunId)}` : Prisma.empty;
  const dg = deductionGroup ? BigInt(deductionGroup) : null;
  const pt = paymentTypeId ? BigInt(paymentTypeId) : null;

  // A template chosen on the run form decides: the run calculates exactly what that template uses.
  if (templateId) {
    const [picked] = await query`
      SELECT template_name, visible_columns, net_columns, payslip_columns FROM payslip_settings WHERE id = ${Number(templateId)}`;
    const cols = templateColumnsJson(picked);
    if (cols) return { columns: cols, source: `the report template "${picked.template_name ?? 'unnamed'}"` };
  }

  if (dg) {
    // Built here, not as `${pt} IS NULL`: Postgres cannot type a bare NULL parameter.
    const samePaymentType = pt ? Prisma.sql`payment_type_id = ${pt}` : Prisma.sql`payment_type_id IS NULL`;
    const [same] = await query`
      SELECT name, columns FROM payrollruns
       WHERE deduction_group = ${dg} AND columns IS NOT NULL AND ${samePaymentType} ${exclude}
       ORDER BY date_start IS NULL, date_start DESC, id DESC LIMIT 1`;
    if (parseRunColumns(same?.columns)) return { columns: same.columns, source: `the previous run "${same.name}"` };
  }

  // Otherwise the template set up for this payment type.
  let tpl = null;
  if (pt) {
    const templates = await query`
      SELECT template_name, deduction_group_id, visible_columns, net_columns, payslip_columns
        FROM payslip_settings WHERE payment_type_id = ${pt}`;
    const eqDg = (t) => dg != null && String(t.deduction_group_id ?? '') === String(dg);
    tpl = templates.find(eqDg) ?? templates.find(t => t.deduction_group_id == null || t.deduction_group_id === '') ?? null;
  }
  const fromTemplate = templateColumnsJson(tpl);
  if (fromTemplate) return { columns: fromTemplate, source: `the report template "${tpl.template_name ?? 'unnamed'}"` };

  if (dg) {
    const [any] = await query`
      SELECT name, columns FROM payrollruns
       WHERE deduction_group = ${dg} AND columns IS NOT NULL ${exclude}
       ORDER BY date_start IS NULL, date_start DESC, id DESC LIMIT 1`;
    if (parseRunColumns(any?.columns)) return { columns: any.columns, source: `the previous run "${any.name}" (a different payment type)` };
  }
  return { columns: null, source: null };
}

/**
 * A column list sent by the client: an array of payroll column ids. Returns
 *   undefined   — not sent (the caller decides),
 *   null        — sent empty: no list, every enabled column in the group runs,
 *   JSON string — the ids, all of which exist,
 *   { error }   — unknown ids.
 */
async function explicitColumns(raw) {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return { error: 'columns must be a list of payroll column ids' };
  const ids = [...new Set(raw.map(String).filter(v => /^\d+$/.test(v)))];
  if (!ids.length) return null;
  const found = await query`SELECT id FROM payrollcolumns WHERE id IN (${Prisma.join(ids.map(Number))})`;
  if (found.length !== ids.length) return { error: 'Some of the selected payroll columns no longer exist — reopen the form and choose again' };
  return JSON.stringify(ids);
}

// GET /payroll/runs/column-suggestion?deduction_group=&payment_type=&exclude= — the column list a run
// with this group and payment type would start with, so the run form can show it before saving.
const getRunColumnSuggestion = asyncHandler(async (req, res) => {
  const num = (v) => (/^\d+$/.test(String(v ?? '')) ? String(v) : null);
  const s = await suggestRunColumns(num(req.query.deduction_group), num(req.query.payment_type), num(req.query.exclude), num(req.query.template));
  respond.ok(res, 'Column suggestion', {
    columns: parseTemplateColumns(s.columns), source: s.source,
    // False until manual-migrations/20261110_payrollrun_template is run on this database.
    templateChoiceAvailable: await hasRunTemplateColumn(),
    // False until manual-migrations/20261203_payrollrun_net_account is run on this database.
    netAccountAvailable: await hasNetAccountColumn(),
  });
});

const createPayrollRun = asyncHandler(async (req, res) => {
  const { name, pay_frequency, date_start, date_end, deduction_group, payment_type } = req.body;
  if (!name?.trim()) return respond.badReq(res, 'Run name is required');
  if (!pay_frequency)  return respond.badReq(res, 'Pay frequency is required');
  const template = await chosenTemplate(req.body.template_id);
  if (template?.error) return respond.badReq(res, template.error);
  const netAccount = await chosenNetAccount(req.body.net_credit_account);
  if (netAccount?.error) return respond.badReq(res, netAccount.error);
  const chosen = await explicitColumns(req.body.columns);
  if (chosen?.error) return respond.badReq(res, chosen.error);
  const columns = chosen !== undefined ? chosen
    : (await suggestRunColumns(deduction_group, payment_type, null, template || null)).columns;
  await exec`
    INSERT INTO payrollruns (name, pay_frequency, date_start, date_end, deduction_group, payment_type_id, columns)
     VALUES (${name.trim()}, ${parseInt(pay_frequency)}, ${toDate(date_start)}, ${toDate(date_end)},
             ${deduction_group ? BigInt(deduction_group) : null}, ${payment_type ? BigInt(payment_type) : null},
             ${columns})`;
  const rows = await query`${RUNS_SELECT} ORDER BY pr.id DESC LIMIT 1`;
  if (rows[0] && template) {
    await exec`UPDATE payrollruns SET template_id = ${BigInt(template)} WHERE id = ${BigInt(rows[0].id)}`;
  }
  if (rows[0] && netAccount) {
    await exec`UPDATE payrollruns SET net_credit_account = ${netAccount} WHERE id = ${BigInt(rows[0].id)}`;
    await logAudit(rows[0].id, 'net_account', req, { from: null, to: netAccount });
  }
  await attachTemplateIds(rows[0]);
  respond.created(res, 'Payroll run created', rows[0] || null);
});

// PUT /payroll/runs/:id — update run metadata (name, dates, frequency, deduction group); blocked on Completed runs.
const updatePayrollRun = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { name, pay_frequency, date_start, date_end, deduction_group, payment_type } = req.body;
  const [run] = await query`SELECT status, name, deduction_group, payment_type_id, columns FROM payrollruns WHERE id = ${BigInt(id)}`;
  if (!run) return respond.notFound(res, 'Run not found');
  if (isRunLocked(run.status)) return respond.badReq(res, `Cannot edit a payroll run that is ${run.status} — its journal has already been posted to the general ledger`);
  // An explicit list from the form wins. Otherwise, moving the run to another group or payment type
  // swaps in the list for the new combination — the old one would calculate the wrong pay.
  const template = await chosenTemplate(req.body.template_id);
  if (template?.error) return respond.badReq(res, template.error);
  const [current] = await attachTemplateIds([{ id }]);
  const currentTemplate = current.template_id ?? null;
  const nextTemplate = template !== undefined ? template : currentTemplate;
  const chosen = await explicitColumns(req.body.columns);
  if (chosen?.error) return respond.badReq(res, chosen.error);
  const groupChanged    = String(run.deduction_group ?? '') !== String(deduction_group ?? '');
  const typeChanged     = String(run.payment_type_id ?? '') !== String(payment_type ?? '');
  const templateChanged = String(nextTemplate ?? '') !== String(currentTemplate ?? '');
  const columns = chosen !== undefined ? chosen
    : (groupChanged || typeChanged || templateChanged) ? (await suggestRunColumns(deduction_group, payment_type, id, nextTemplate)).columns
    : run.columns;
  // Where the money goes is part of what was approved, so it cannot change after submission. A GL Failed
  // run was already approved too: recalculating sends it round for approval again.
  const netAccount = await chosenNetAccount(req.body.net_credit_account);
  if (netAccount?.error) return respond.badReq(res, netAccount.error);
  const currentNetAccount = await readNetAccount(id);
  const netAccountChanged = netAccount !== undefined && netAccount !== currentNetAccount;
  if (netAccountChanged && ['Pending Approval', 'Approved', 'GL Failed'].includes(run.status)) {
    return respond.badReq(res, `Cannot change the net pay account of a run that is ${run.status} — reject or recalculate it first, so the new account is approved`);
  }
  // An approver is looking at this exact report — its columns and layout must not move under them.
  if (['Pending Approval', 'Approved'].includes(run.status)
      && (String(columns ?? '') !== String(run.columns ?? '') || String(nextTemplate ?? '') !== String(currentTemplate ?? ''))) {
    return respond.badReq(res, `Cannot change the columns or report template of a run that is ${run.status} — withdraw or reject it first`);
  }
  if (netAccountChanged) {
    await exec`UPDATE payrollruns SET net_credit_account = ${netAccount} WHERE id = ${BigInt(id)}`;
    await logAudit(id, 'net_account', req, { from: currentNetAccount, to: netAccount });
  }
  if (template !== undefined && template !== currentTemplate) {
    await exec`UPDATE payrollruns SET template_id = ${template ? BigInt(template) : null} WHERE id = ${BigInt(id)}`;
  }
  await exec`
    UPDATE payrollruns SET
      name=${name?.trim() || run.name},
      pay_frequency=${pay_frequency ? parseInt(pay_frequency) : null},
      date_start=${toDate(date_start)},
      date_end=${toDate(date_end)},
      deduction_group=${deduction_group ? BigInt(deduction_group) : null},
      payment_type_id=${payment_type ? BigInt(payment_type) : null},
      columns=${columns ?? null},
      updated_at=NOW()
     WHERE id=${BigInt(id)}`;
  const rows = await query`${RUNS_SELECT} WHERE pr.id = ${BigInt(id)}`;
  await attachTemplateIds(rows[0]);
  const columnsChanged = String(columns ?? '') !== String(run.columns ?? '');
  respond.ok(res, columnsChanged && run.status !== 'Draft' ? 'Updated — generate the payroll again so it uses the new columns' : 'Updated', rows[0] || null);
});

// DELETE /payroll/runs/:id — delete a Draft or Processing run and its payroll data; blocked on Completed runs.
const deletePayrollRun = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const [run] = await query`SELECT status FROM payrollruns WHERE id = ${BigInt(id)}`;
  if (!run) return respond.notFound(res, 'Run not found');
  if (isRunLocked(run.status)) return respond.badReq(res, `Cannot delete a payroll run that is ${run.status} — its journal has already been posted to the general ledger`);
  await exec`DELETE FROM payrolldata WHERE payroll = ${BigInt(id)}`;
  await exec`DELETE FROM payrollrun_stages WHERE run_id = ${BigInt(id)}`;
  await exec`DELETE FROM payrollruns WHERE id = ${BigInt(id)}`;
  respond.ok(res, 'Deleted');
});

// ── Generate ──────────────────────────────────────────────────────────────────
// POST /payroll/runs/:id/generate — compute each employee's payroll column values using the calculation engine
// (salary components, formulas, add/sub columns, bracket rules) and store results in payrolldata.
// Reports missing salary components and employees with no salary setup for diagnostics.
const generatePayroll = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const [run] = await query`${RUNS_SELECT} WHERE pr.id = ${BigInt(id)}`;
  if (!run) return respond.notFound(res, 'Run not found');
  if (isRunLocked(run.status))           return respond.badReq(res, `Cannot regenerate a payroll run that is ${run.status} — its journal has already been posted to the general ledger`);
  if (run.status === 'Pending Approval') return respond.badReq(res, 'Withdraw the approval request before regenerating');
  if (run.status === 'Approved')         return respond.badReq(res, 'Cannot regenerate an approved payroll run');

  // A run that has already been posted to the GL is closed to further work, even after a rejection.
  // A rejected posting never reaches the main GL accounts, so there is nothing to reverse — but the
  // reference was consumed, and re-running this payroll under it would post a second batch against a
  // spent reference. The correct recovery is a NEW run, which gets its own reference; this one stays
  // as the historical record of what was sent and why it was refused.
  if (run.document_ref) {
    return respond.badReq(res,
      `This payroll was already posted to the GL (reference ${run.document_ref}) and cannot be regenerated. ` +
      `Create a new payroll run for this period instead — the rejected posting never reached the main GL accounts, so no reversal is needed.`);
  }

  // Mark as Processing and clear any prior approval state
  await exec`UPDATE payrollruns SET status='Processing', submitted_by=NULL, approved_by=NULL, approved_at=NULL, rejection_reason=NULL, updated_at=NOW() WHERE id=${BigInt(id)}`;
  await exec`DELETE FROM payrollrun_stages WHERE run_id = ${BigInt(id)}`; // clear any prior approval progress

  // Load all enabled columns — no pay_frequency filter; columns are not per-frequency.
  // A column's calculation groups (payrollcolumn_groups) mean "only run for employees in those
  // groups"; no groups = universal. A run with its own column list produces exactly those columns
  // instead (listed ones load even if since disabled); every column stays loaded so a listed
  // aggregate (Gross, Total Deductions…) can still resolve the columns it adds up.
  const runCols = parseRunColumns(run.columns);
  const runColIds = runCols ? [...runCols].map(Number).filter(Number.isFinite) : [];
  const listedFilter = runColIds.length ? Prisma.sql`OR id IN (${Prisma.join(runColIds)})` : Prisma.empty;
  const allCols = await query`
    SELECT id, name, calculation_function,
            payment_deduction, colorder, default_value, calculation_rule
     FROM payrollcolumns
     WHERE enabled='Yes' ${listedFilter}
     ORDER BY COALESCE(colorder, 99999), id`;
  if (!allCols.length) return respond.ok(res, 'No enabled payroll columns found', []);
  await attachColumnGroups(allCols);
  const { compNameById } = await attachColumnRefs(allCols);

  // Load payroll employees (optionally scoped to the run's deduction group). Active employees only:
  // payroll enrolment (payrollemployees) is never removed when someone leaves, so without the status
  // check every terminated employee kept being paid — 136 of 429 in one migrated UTB run — and, having
  // no bank account on file, blocked the GL journal from balancing.
  const groupFilter = run.deduction_group ? Prisma.sql`AND pe.deduction_group = ${BigInt(run.deduction_group)}` : Prisma.empty;
  const payrollEmps = await query`
    SELECT pe.id, pe.employee, pe.deduction_group, pe.deduction_exemptions
     FROM payrollemployees pe
     JOIN employee e ON e.id = pe.employee AND e.status = '1'
     WHERE pe.pay_frequency = ${parseInt(run.pay_frequency)} ${groupFilter}`;
  if (!payrollEmps.length) return respond.ok(res, 'No active employees found for this pay frequency', []);

  // Load all saved calculations with their items
  const savedCalcs = await query`
    SELECT sc.id, sc.name, sc.target_type, sc.target_name, sc.calculation_group_id
    FROM savedcalculations sc`;
  const calcItems = await query`SELECT * FROM calculationprocessitems ORDER BY sort_order`;
  savedCalcs.forEach(sc => {
    sc.items = calcItems.filter(i => String(i.saved_calculation_id) === String(sc.id));
  });

  // Load salary components for all employees — use plain numeric strings as keys
  // (serialize() turns BigInt → string, but the exact format can differ; normalise to Number string)
  const empIdNums = payrollEmps.map(e => String(Number(e.employee)));
  const empIdBigs = payrollEmps.map(e => BigInt(e.employee));

  // Build each employee's salary map from inherited paygrade/notch components + per-employee exceptions.
  const { salaryByEmp, notchWarning, salaryRowsFound, notchRowsFound } = await buildSalaryByEmp(empIdBigs);

  // Diagnostics
  const emptySalaryEmps = empIdNums.filter(eid => !salaryByEmp[eid] || Object.keys(salaryByEmp[eid]).length === 0);

  // Detect salary components that applicable payroll columns need but no selected employee has.
  // Columns with a default value can still calculate without an employee salary row, so skip them.
  // Scope the check to columns that actually appear on THIS run's report template — a column that is
  // enabled system-wide but not shown on this run (e.g. an ungrouped "Union Dues" deduction the template
  // omits) must not trip a "no salary values" warning for a figure the user never sees. Fall back to the
  // group-scoped applicability rule when the run has no report template.
  const runTemplate = await resolveRunTemplate(id);
  const templateColIds = new Set(parseTemplateColumns(runTemplate?.visible_columns));
  const applicableCols = allCols.filter(col => {
    // The template is checked first: nearly every run carries its own column list, and a column taken
    // off the template stays on that list, so checking the list alone kept warning about it.
    if (templateColIds.size) return templateColIds.has(String(col.id)) && (!runCols || runCols.has(String(col.id)));
    if (runCols) return runCols.has(String(col.id));
    return !col.groupIds.length || payrollEmps.some(pe => col.groupIds.includes(String(pe.deduction_group ?? '')));
  });
  const neededComponents = new Set();
  applicableCols.forEach(col => {
    const hasDefault = (parseFloat(col.default_value || '0') || 0) > 0;
    if (hasDefault) return;
    if (col.calculation_function && col.calculation_function.trim()) return;
    (col.componentNames || []).map(s => String(s).trim().toUpperCase()).filter(Boolean)
      .forEach(name => neededComponents.add(name));
  });
  const foundComponents = new Set();
  empIdNums.forEach(eid => {
    Object.keys(salaryByEmp[eid] || {}).forEach(key => foundComponents.add(key));
  });
  const missingComponents = [...neededComponents].filter(name => !foundComponents.has(name));

  // Delete previous data for this run
  await exec`DELETE FROM payrolldata WHERE payroll = ${BigInt(id)}`;

  // Calculate everything first, then write it in batches.
  //
  // calcColumn is pure CPU — it takes no database handle — so the whole grid can be computed before
  // anything is written. That matters because the database may be across a slow link: one INSERT per
  // employee per column is tens of thousands of round trips, and at a few hundred milliseconds each
  // the request dies long before it finishes, leaving a half-generated run. The cost of a write is
  // the NUMBER OF STATEMENTS, not the number of rows, so batching turns hours into seconds.
  const values = [];
  for (const pe of payrollEmps) {
    const eid = String(Number(pe.employee));
    const salaryMap = salaryByEmp[eid] || {};
    const cache = {};
    for (const col of allCols) {
      if (runCols) {
        // The run's own list decides, for everyone in the run (legacy behaviour).
        if (!runCols.has(String(col.id))) continue;
      } else if (col.groupIds.length && !col.groupIds.includes(String(pe.deduction_group ?? ''))) {
        // Skip group-specific columns for employees not in any of the column's groups.
        // A column with no groups is universal and always runs.
        continue;
      }
      const amount = calcColumn(col, salaryMap, allCols, savedCalcs, pe.employee, pe.deduction_exemptions, cache, { compNameById });
      values.push(Prisma.sql`(${BigInt(id)}, ${BigInt(pe.employee)}, ${parseInt(col.id)}, ${String(amount)})`);
    }
  }

  // 4 parameters per row, kept well under the 65535-parameter limit both drivers impose.
  const ROWS_PER_INSERT = 2000;
  for (let i = 0; i < values.length; i += ROWS_PER_INSERT) {
    const chunk = values.slice(i, i + ROWS_PER_INSERT);
    await exec`INSERT INTO payrolldata (payroll, employee, payroll_item, amount) VALUES ${Prisma.join(chunk)}`;
  }

  await logAudit(id, 'generate', req, { employees: payrollEmps.length, columns: allCols.length });
  logActivity({ module: 'Payroll', action: 'generate', entityId: String(id), entityName: run.name, ...fromReq(req), details: { employees: payrollEmps.length } });
  respond.ok(res, 'Payroll generated', {
    employees:           payrollEmps.length,
    columns:             allCols.length,
    salaryRowsFound:     salaryRowsFound,
    notchRowsFound:      notchRowsFound,
    empsWithNoSalary:    emptySalaryEmps.length,
    missingComponents,
    notchWarning,
  });
});

// ── Grid data ─────────────────────────────────────────────────────────────────
/** Parse a payslip template's visible_columns (JSON array of column ids) into a string[] — tolerant of null,
 *  already-parsed arrays, or malformed JSON. */
function parseTemplateColumns(raw) {
  if (raw == null) return [];
  let arr = raw;
  if (typeof raw === 'string') { try { arr = JSON.parse(raw); } catch { return []; } }
  return Array.isArray(arr) ? arr.map(String).filter(v => v !== '') : [];
}

/** The template chosen on the run form (payrollruns.template_id), or null when none is set, it was
 *  deleted, or the database is not migrated. `fields` is the column list to read. */
async function chosenRunTemplate(runId, fields) {
  const chosenId = (await attachTemplateIds([{ id: runId }]))[0]?.template_id;
  if (!chosenId) return null;
  const [tpl] = await query`SELECT ${fields} FROM payslip_settings WHERE id = ${Number(chosenId)}`;
  return tpl ?? null;
}

/**
 * Resolve the report template (payslip_settings row) that applies to a run: the one chosen on the run
 * form when set, else the client's precedence — exact payment-type + deduction-group match, then
 * payment-type-only, then group-only, then a global default (neither set). Returns null when nothing matches.
 */
async function resolveRunTemplate(runId) {
  const [run] = await query`SELECT payment_type_id, deduction_group, template_snapshot FROM payrollruns WHERE id = ${BigInt(runId)} LIMIT 1`;
  if (!run) return null;

  // A finalised run carries the template as it stood when the journal was posted. Its report is
  // evidence of what was paid, so it must not change because someone later edited the template.
  // Runs finalised before snapshots existed have none and fall through to live resolution — which
  // is the old behaviour, preserved deliberately rather than back-filled with today's template.
  if (run.template_snapshot) {
    try {
      const snap = JSON.parse(run.template_snapshot);
      // `frozen` tells callers this came from the snapshot rather than the live template, so the UI
      // can say the layout is fixed instead of letting someone edit a template expecting an effect.
      if (snap && typeof snap === 'object') return { ...snap, frozen: true };
    } catch {
      // A corrupt snapshot must not break the report; fall through and resolve live.
      console.warn(`[payroll] run ${runId} has an unreadable template_snapshot — resolving live instead`);
    }
  }

  const chosen = await chosenRunTemplate(runId, Prisma.sql`payment_type_id, deduction_group_id, visible_columns, net_columns, payslip_columns`);
  if (chosen) return chosen;

  const pt = run.payment_type_id != null ? String(run.payment_type_id) : '';
  const dg = run.deduction_group != null ? String(run.deduction_group) : '';
  const templates = await query`SELECT payment_type_id, deduction_group_id, visible_columns, net_columns, payslip_columns FROM payslip_settings`;
  const eq = (a, b) => String(a ?? '') === String(b ?? '');
  return (
    (pt && dg && templates.find(t => eq(t.payment_type_id, pt) && eq(t.deduction_group_id, dg))) ||
    (pt && templates.find(t => eq(t.payment_type_id, pt) && (t.deduction_group_id == null || t.deduction_group_id === ''))) ||
    (dg && templates.find(t => (t.payment_type_id == null || t.payment_type_id === '') && eq(t.deduction_group_id, dg))) ||
    templates.find(t => (t.payment_type_id == null || t.payment_type_id === '') && (t.deduction_group_id == null || t.deduction_group_id === '')) ||
    null
  );
}

/**
 * Capture the run's currently-resolved report template as JSON, for storing on the run.
 *
 * Called when a run's journal reaches the bank. Returns null when nothing matches — a run with no
 * template shows every column, and that stays true however templates change later, so there is
 * nothing to freeze.
 *
 * Resolves live on purpose: a run being finalised has no snapshot yet, and if it somehow did, the
 * COALESCE at the call site keeps the first one rather than overwriting it.
 */
async function snapshotRunTemplate(runId) {
  const [run] = await query`SELECT payment_type_id, deduction_group FROM payrollruns WHERE id = ${BigInt(runId)} LIMIT 1`;
  if (!run) return null;
  const pt = run.payment_type_id != null ? String(run.payment_type_id) : '';
  const dg = run.deduction_group != null ? String(run.deduction_group) : '';
  const templates = await query`SELECT * FROM payslip_settings`;
  const eq = (a, b) => String(a ?? '') === String(b ?? '');
  const chosenId = (await attachTemplateIds([{ id: runId }]))[0]?.template_id;
  const t = (
    (chosenId && templates.find(x => eq(x.id, chosenId))) ||
    (pt && dg && templates.find(x => eq(x.payment_type_id, pt) && eq(x.deduction_group_id, dg))) ||
    (pt && templates.find(x => eq(x.payment_type_id, pt) && (x.deduction_group_id == null || x.deduction_group_id === ''))) ||
    (dg && templates.find(x => (x.payment_type_id == null || x.payment_type_id === '') && eq(x.deduction_group_id, dg))) ||
    templates.find(x => (x.payment_type_id == null || x.payment_type_id === '') && (x.deduction_group_id == null || x.deduction_group_id === '')) ||
    null
  );
  if (!t) return null;
  // Store the id and name too so the report can say which template it was rendered from, and so a
  // renamed or deleted template is still traceable.
  return JSON.stringify({
    template_id: t.id != null ? String(t.id) : null,
    template_name: t.template_name ?? null,
    payment_type_id: t.payment_type_id != null ? String(t.payment_type_id) : null,
    deduction_group_id: t.deduction_group_id != null ? String(t.deduction_group_id) : null,
    visible_columns: t.visible_columns ?? null,
    net_columns: t.net_columns ?? null,
    payslip_columns: t.payslip_columns ?? null,
    company_name: t.company_name ?? null,
    company_address: t.company_address ?? null,
    header_note: t.header_note ?? null,
    footer_note: t.footer_note ?? null,
    accent_color: t.accent_color ?? null,
    show_emp_id: !!t.show_emp_id,
    show_department: !!t.show_department,
    show_position: !!t.show_position,
    show_bank_account: !!t.show_bank_account,
    snapshot_at: new Date().toISOString(),
  });
}

// GET /payroll/runs/:id/data — retrieve all payroll cells for a run (employee × column), with stale-column warning count.
const getPayrollData = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const cells = await query`
    SELECT pd.id, pd.employee, pd.payroll_item, pd.amount,
           TRIM(CONCAT(COALESCE(e.firstName,''), ' ', COALESCE(e.lastName,''))) AS emp_name,
           e.employee_id AS emp_code, dept.title AS department,
           pc.name AS column_name, pc.colorder, pc.payment_deduction,
           COALESCE(pc.visible, TRUE) AS visible
    FROM   payrolldata pd
    LEFT JOIN employee       e  ON e.id  = pd.employee
    LEFT JOIN companystructures dept ON dept.id = e.departmentId
    LEFT JOIN payrollcolumns pc ON pc.id = pd.payroll_item
    WHERE  pd.payroll = ${BigInt(id)}
    ORDER BY emp_name, COALESCE(pc.colorder, 99999), pc.id`;

  // Stale-column warning: only columns that would actually appear in THIS run's report count. A run resolves
  // to a report template (payslip_settings) by payment type + deduction group; its `visible_columns` is the
  // set the report shows. So we warn only when a *template* column is missing from the run's stored cells —
  // brand-new enabled columns that aren't in the template are irrelevant and must not nag "recalculate".
  // When a run has no matching template, fall back to all enabled columns (the report shows them all).
  const template = await resolveRunTemplate(id);
  const colsInRun = new Set(cells.map(r => String(r.payroll_item)));
  const enabledCols = await query`SELECT id FROM payrollcolumns WHERE enabled='Yes'`;
  const enabledIds = new Set(enabledCols.map(c => String(c.id)));

  let staleColumnCount;
  let relevantColCount;
  const templateCols = parseTemplateColumns(template?.visible_columns);
  if (templateCols.length) {
    // Only template columns that are currently enabled can appear in a recalculated run — a template entry
    // for a disabled column can never be filled, so it must not count as "stale".
    const relevant = templateCols.filter(cid => enabledIds.has(String(cid)));
    relevantColCount = relevant.length;
    staleColumnCount = relevant.filter(cid => !colsInRun.has(String(cid))).length;
  } else {
    relevantColCount = enabledIds.size;
    staleColumnCount = Math.max(0, relevantColCount - colsInRun.size);
  }

  // Expose the run's resolved report-template column sets so any consumer (e.g. the approver's review)
  // renders exactly the columns this run's report shows, not a general all-columns view. Null when the run
  // has no matching template — consumers then fall back to each column's own visible/include_in_net flags.
  const templateVisibleCols = templateCols.length ? templateCols : null;
  const templateNetCols = template ? parseTemplateColumns(template.net_columns) : [];
  const templatePayslipCols = template ? parseTemplateColumns(template.payslip_columns) : [];

  // Return the whole resolved template, snapshot included. The client used to re-resolve it from
  // its own live list of templates, which meant a finalised run's grid still followed later edits
  // even though the server was correctly serving the snapshot. Anything rendering this run must use
  // THIS object, not look the template up again.
  respond.ok(res, 'Payroll data retrieved', {
    cells, staleColumnCount, totalEnabledCols: relevantColCount,
    templateVisibleCols,
    templateNetCols: templateNetCols.length ? templateNetCols : null,
    templatePayslipCols: templatePayslipCols.length ? templatePayslipCols : null,
    // Null when no template matches; the client then falls back to each column's own flags.
    reportTemplate: template ?? null,
    // True once the run's layout is frozen — the UI can say so rather than implying edits apply.
    templateFrozen: !!template?.frozen,
  });
});

// GET /payroll/runs/:id/debug — re-run the calculation engine in read-only mode and return the raw salary map
// plus each column's computed value per employee; used for troubleshooting incorrect payroll results.
const debugPayrollRun = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const [run] = await query`SELECT id, pay_frequency, deduction_group, columns FROM payrollruns WHERE id = ${BigInt(id)} LIMIT 1`;
  if (!run) return respond.notFound(res, 'Run not found');

  // Same column selection as generatePayroll.
  const runCols = parseRunColumns(run.columns);
  const runColIds = runCols ? [...runCols].map(Number).filter(Number.isFinite) : [];
  const listedFilter = runColIds.length ? Prisma.sql`OR id IN (${Prisma.join(runColIds)})` : Prisma.empty;
  const allCols = await query`
    SELECT id, name, calculation_function,
            payment_deduction, colorder, default_value, calculation_rule
     FROM payrollcolumns WHERE enabled='Yes' ${listedFilter} ORDER BY COALESCE(colorder, 99999), id`;
  await attachColumnGroups(allCols);
  const { compNameById } = await attachColumnRefs(allCols);

  const groupFilter = run.deduction_group ? Prisma.sql`AND pe.deduction_group = ${BigInt(run.deduction_group)}` : Prisma.empty;
  const payrollEmps = await query`
    SELECT pe.id, pe.employee, pe.deduction_group, pe.deduction_exemptions
     FROM payrollemployees pe WHERE pe.pay_frequency = ${parseInt(run.pay_frequency)} ${groupFilter}`;

  const empIdBigs = payrollEmps.map(e => BigInt(e.employee));
  const { salaryByEmp, notchLinkedComp } = await buildSalaryByEmp(empIdBigs);

  const savedCalcs = await query`SELECT sc.id, sc.name, sc.target_type, sc.target_name FROM savedcalculations sc`;
  const calcItems = await query`SELECT * FROM calculationprocessitems ORDER BY sort_order`;
  savedCalcs.forEach(sc => { sc.items = calcItems.filter(i => String(i.saved_calculation_id) === String(sc.id)); });

  const result = payrollEmps.map(pe => {
    const eid = String(Number(pe.employee));
    const salaryMap = salaryByEmp[eid] || {};
    const cache = {};
    const colResults = [];
    for (const col of allCols) {
      if (runCols ? !runCols.has(String(col.id))
                  : (col.groupIds.length && !col.groupIds.includes(String(pe.deduction_group ?? '')))) continue;
      const amount = calcColumn(col, salaryMap, allCols, savedCalcs, pe.employee, pe.deduction_exemptions, cache, { compNameById });
      colResults.push({ id: col.id, name: col.name, salary_components: (col.componentNames || []).join(','), default_value: col.default_value, calculation_function: col.calculation_function, amount });
    }
    return { employee: eid, salaryMap, columns: colResults };
  });

  respond.ok(res, 'Debug info', { notchLinkedComponent: notchLinkedComp?.name || null, employees: result });
});

// PUT /payroll/runs/:id/data/:itemId — manually override a single payroll cell amount (for corrections before finalization).
const updatePayrollDataItem = asyncHandler(async (req, res) => {
  const { id, itemId } = req.params;
  const { amount } = req.body;
  const [run] = await query`SELECT status FROM payrollruns WHERE id = ${BigInt(id)}`;
  if (!run) return respond.notFound(res, 'Run not found');
  if (isRunLocked(run.status)) return respond.badReq(res, `Cannot edit amounts on a payroll run that is ${run.status} — its journal has already been posted to the general ledger`);
  await exec`UPDATE payrolldata SET amount = ${String(amount ?? '')} WHERE id = ${parseInt(itemId)} AND payroll = ${BigInt(id)}`;
  respond.ok(res, 'Updated');
});

// ── Lookup by GL reference ────────────────────────────────────────────────────
/**
 * Record one call to the payroll lookup in payroll_api_access_log.
 *
 * Written with prisma.payroll_api_access_log.create rather than raw SQL so the same code runs on
 * MySQL and Postgres — Prisma emits the right dialect, and the `payroll_run` BigInt is bound as a
 * parameter instead of being interpolated (the two providers disagree on bigint literal handling).
 *
 * Never allowed to fail the request: an audit write that 500s the caller would make the endpoint
 * less reliable than it is unlogged. Failures are reported to the console instead.
 */
async function logPayrollApiAccess(req, { reference, runId, outcome, employeeCount }) {
  try {
    const self = req.self || {};
    await prisma.payroll_api_access_log.create({
      data: {
        // Only set when the caller authenticated with an employee identity (mobileAuth populates
        // req.self from x-employee-id). The lookup is key-only, so these are normally null and the
        // audit trail rests on reference + ip + user_agent + timestamp instead. Never any employee
        // from inside the returned run.
        employee:       self.id ? BigInt(self.id) : null,
        employee_code:  self.code ?? null,
        employee_name:  self.name ?? null,
        reference:      reference || null,
        payroll_run:    runId != null ? BigInt(runId) : null,
        outcome,
        employee_count: employeeCount ?? null,
        ip:             req.headers['x-forwarded-for']?.split(',')[0]?.trim() ?? req.socket?.remoteAddress ?? null,
        // Truncated to the column width; a long or hostile UA must not error the insert.
        user_agent:     (req.headers['user-agent'] || '').slice(0, 255) || null,
      },
    });
  } catch (e) {
    console.error('[payroll api log] could not record access:', e.message);
  }
}

// GET /payroll/runs/by-reference/:reference — fetch one finalized run by the GL document reference
// stored on payrollruns.document_ref, with every employee as an object carrying their posting columns.
//
// Auth is the mobile model (x-api-key + x-employee-id), NOT the web app's JWT — see
// middleware/mobileAuth.js. Because that model does not bind identity to the caller, every call here
// is recorded in payroll_api_access_log, including the ones that are refused.
//
// Only runs that actually posted to the GL have a document_ref, so Draft / GL Failed runs (and runs
// finalized while payroll GL posting was switched off) are not reachable here by design.
//
// When no payroll run holds the reference, the other GL-posting modules are searched
// (helpers/glReferenceLookup.js) and their record is returned in a common envelope. Every response
// carries `module` ('payroll', 'leave', 'out_of_station', ...) so the caller can tell the shapes apart.
//
// The employee rows mirror buildAndPostGL: the same posting_column='Yes' filter and the same derived
// net pay (earnings - deductions), so this reports what was posted rather than a second calculation.
const getPayrollByReference = asyncHandler(async (req, res) => {
  const reference = String(req.params.reference || '').trim();
  if (!reference) {
    await logPayrollApiAccess(req, { reference, runId: null, outcome: 'bad_request', employeeCount: null });
    return respond.badReq(res, 'Reference number is required');
  }

  const [run] = await query`${RUNS_SELECT} WHERE pr.document_ref = ${reference} LIMIT 1`;
  if (!run) {
    // Not a payroll run — every other module that posts to the GL (leave allowance, out of station,
    // end of service, staff/dependent medical, hospital claims) stores its reference too.
    const other = await findGLReference(reference);
    if (other) {
      // outcome carries the module (the log has no module column); payroll_run stays null.
      await logPayrollApiAccess(req, {
        reference, runId: null, outcome: `ok:${other.module}`.slice(0, 20), employeeCount: other.employeeCount,
      });
      return respond.ok(res, `${other.moduleLabel} posting retrieved`, other);
    }
    // Logged too: repeated misses from one caller is what probing for valid references looks like.
    await logPayrollApiAccess(req, { reference, runId: null, outcome: 'not_found', employeeCount: null });
    return respond.notFound(res, 'No GL posting found for that reference number');
  }

  // Currency/branch fallbacks come from the same GL config the posting used.
  const apiCfg = await getApiConfig();
  let glExtra = {};
  try { glExtra = JSON.parse(apiCfg.gl_extra || '{}'); } catch {}
  // Every employee is paid in the same currency, so this is the ONE source of truth: the
  // general_currency control setting, falling back to the GL config. Deliberately not read from
  // payrollemployees.currency -- that per-employee free text held "Cedis"/"GHS" while the system
  // ran on Leones, and those values were posted to the bank as the journal currency.
  const systemCurrency = await getSystemCurrency(glExtra.currency);
  const defaultBranch   = glExtra.branch   || '000';

  // bankAccount is aliased to the single-case `bank_account` deliberately. Postgres folds unquoted
  // identifiers, so selecting e.bankAccount returns the result key `bankaccount` there but
  // `bankAccount` on MySQL; reading row.bankAccount would be undefined on Postgres and every bank
  // account would silently serialise to null. A lower-case alias reads identically on both.
  const postingRows = await query`
    SELECT pd.employee, pd.amount,
           pc.name AS col_name, pc.payment_deduction, pc.salarycomponent_gl, pc.posting_branch,
           TRIM(CONCAT(COALESCE(e.firstName,''), ' ', COALESCE(e.lastName,''))) AS emp_name,
           e.employee_id AS emp_code,
           e.bankAccount AS bank_account,
           ${systemCurrency} AS currency
    FROM   payrolldata pd
    JOIN   payrollcolumns    pc ON pc.id       = pd.payroll_item
    JOIN   employee           e  ON e.id        = pd.employee
    WHERE  pd.payroll = ${BigInt(run.id)} AND pc.posting_column = 'Yes'
    ORDER  BY pd.employee, COALESCE(pc.colorder, 99999)`;

  const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
  const byEmp = new Map();   // keyed by employee id, insertion order = the ORDER BY above

  for (const row of postingRows) {
    const amount = parseFloat(row.amount || '0');
    // Skip zero/blank cells — buildAndPostGL does the same, so they never reached the GL either.
    if (!amount || amount <= 0) continue;
    // Same rule as buildGLJournal — a legacy Net Salary column is not a component.
    if (isNetSalaryColumn(row.col_name, row.salarycomponent_gl)) continue;

    const key = String(row.employee);
    if (!byEmp.has(key)) {
      byEmp.set(key, {
        employeeId:  key,
        employeeCode: row.emp_code || '',
        name:        row.emp_name,
        bankAccount: row.bank_account || null,
        currency:    systemCurrency,
        branch:      row.posting_branch || defaultBranch,
        columns:     [],
        earnings:    0,
        deductions:  0,
        netPay:      0,
      });
    }
    const emp = byEmp.get(key);

    emp.columns.push({
      name:      row.col_name,
      amount:    round2(amount),
      type:      row.payment_deduction,          // 'Payment' | 'Deduction'
      glAccount: row.salarycomponent_gl || null, // null → the run fell back to the env-level GL
      branch:    row.posting_branch || defaultBranch,
      currency:  systemCurrency,
    });

    if (row.payment_deduction === 'Deduction') emp.deductions += amount;
    else if (row.payment_deduction === 'Payment') emp.earnings += amount;
  }

  // Net pay is not a stored column — it is always earnings minus deductions, matching the cash leg
  // buildAndPostGL synthesizes for the journal.
  const employees = Array.from(byEmp.values()).map(emp => ({
    ...emp,
    earnings:   round2(emp.earnings),
    deductions: round2(emp.deductions),
    netPay:     round2(emp.earnings - emp.deductions),
  }));

  const totals = employees.reduce((acc, e) => ({
    earnings:   round2(acc.earnings   + e.earnings),
    deductions: round2(acc.deductions + e.deductions),
    netPay:     round2(acc.netPay     + e.netPay),
  }), { earnings: 0, deductions: 0, netPay: 0 });

  // ── Per-column summary ──────────────────────────────────────────────────────
  // The per-employee `columns` above answer "what makes up this person's pay"; this answers "what
  // does this run owe against each posting column", which is the view needed to reconcile the run
  // against the GL journal. buildAndPostGL emits one line per column per employee grouped by GL
  // account, so summing the same rows the same way reproduces the posted debit/credit totals.
  //
  // Keyed by column NAME alone: one row per payroll column, which is how the run is read and
  // approved. Several columns legitimately share a GL account (Clothing, Overtime and Steward
  // Allowance all post to 0099877 here), so the account is deliberately NOT part of the key —
  // including it would split nothing useful and would make one column appear twice on the rare
  // occasion its rows carried different accounts. `glAccounts` records every distinct account seen
  // for the column, so that case stays visible instead of being silently collapsed.
  const byColumn = new Map();
  for (const emp of employees) {
    for (const col of emp.columns) {
      const key = col.name;
      if (!byColumn.has(key)) {
        byColumn.set(key, {
          name:          col.name,
          type:          col.type,               // 'Payment' | 'Deduction'
          glAccount:     col.glAccount,          // null = posted against the env-level fallback GL
          glAccounts:    new Set(),
          currency:      col.currency,
          employeeCount: 0,
          amount:        0,
        });
      }
      const agg = byColumn.get(key);
      agg.glAccounts.add(col.glAccount ?? null);
      agg.employeeCount += 1;
      agg.amount        += col.amount;
    }
  }

  // Payments before deductions, then largest first — the order a reconciler reads them in.
  const columnSummary = Array.from(byColumn.values())
    .map(c => ({
      ...c,
      amount: round2(c.amount),
      // Normally a single account; more than one means the run posted this column to different
      // accounts across employees, which a reconciler needs to see rather than have averaged away.
      glAccounts: [...c.glAccounts],
    }))
    .sort((a, b) => (a.type === b.type ? b.amount - a.amount : a.type === 'Payment' ? -1 : 1));

  // Net pay is synthesized by buildAndPostGL as the cash leg rather than read from a column, so it
  // is reported separately: `columnSummary` sums to earnings + deductions, and the net-pay credit
  // is what balances them. Employees whose net is zero or negative are skipped by the journal, so
  // the count here is the number of employees who actually received a cash credit.
  const netPayLine = {
    name:          'Net Pay',
    type:          'Credit',
    glAccount:     await readNetAccount(run.id), // null = each line credits the employee's own bank account
    currency:      systemCurrency,
    employeeCount: employees.filter(e => e.netPay > 0).length,
    amount:        round2(employees.reduce((s, e) => s + (e.netPay > 0 ? e.netPay : 0), 0)),
  };

  await logPayrollApiAccess(req, {
    reference, runId: run.id, outcome: 'ok', employeeCount: employees.length,
  });

  respond.ok(res, 'Payroll run retrieved', {
    ...run,
    module: 'payroll',
    moduleLabel: 'Payroll',
    reference,
    employeeCount: employees.length,
    totals,
    columnSummary,
    netPay: netPayLine,
    employees,
  });
});

// Net pay is never a payroll column here: the journal synthesizes it (earnings − deductions) and the
// reports carry their own default Net Pay column. Migrated runs still hold the legacy system's "Net …"
// columns — Net Salary, and a per-component take-home for each allowance (Net Rent Allowance =
// Rent Allowance, Net Rice Subsidy = Rice Subsidy − Tax on Rice Subsidy, NET PAYE Backlog, Net Cloth
// Allowance…). All are stored as posting DEDUCTIONS with no GL account, so counting one both drops it
// out as "unmapped" and cancels the payment it describes, leaving a negative net pay and an
// unbalanced journal. Ignore them wherever posting totals are built. A "Net" column that HAS been
// given a GL account is a deliberate posting and still counts.
const isNetSalaryColumn = (name, glAccount) =>
  !String(glAccount || '').trim() && /^net\b/i.test(String(name || '').trim());

// ── GL journal builder (shared by posting + the GL Summary report) ───────────
// Builds the exact debit/credit lines a run would post, without sending anything. The GL Summary
// report reads the same lines, so what it shows is what the bank receives.
async function buildGLJournal(id) {
  const apiCfg = await getApiConfig();
  let glExtra  = {};
  try { glExtra = JSON.parse(apiCfg.gl_extra || '{}'); } catch {}
  // Every employee is paid in the same currency, so this is the ONE source of truth: the
  // general_currency control setting, falling back to the GL config. Deliberately not read from
  // payrollemployees.currency -- that per-employee free text held "Cedis"/"GHS" while the system
  // ran on Leones, and those values were posted to the bank as the journal currency.
  const systemCurrency = await getSystemCurrency(glExtra.currency);
  const defaultBranch   = glExtra.branch   || '000';

  const postingRows = await query`
    SELECT pd.employee, pd.amount,
           pc.name AS col_name, pc.payment_deduction, pc.salarycomponent_gl, pc.posting_branch,
           TRIM(CONCAT(COALESCE(e.firstName,''), ' ', COALESCE(e.lastName,''))) AS emp_name,
           e.employee_id AS emp_code,
           e.bankAccount,
           ${systemCurrency} AS currency
    FROM   payrolldata pd
    JOIN   payrollcolumns    pc ON pc.id       = pd.payroll_item
    JOIN   employee           e  ON e.id        = pd.employee
    WHERE  pd.payroll = ${BigInt(id)} AND pc.posting_column = 'Yes'
    ORDER  BY pd.employee, COALESCE(pc.colorder, 99999)`;

  const debitAccounts  = [];
  const creditAccounts = [];

  const fallbackExpenseGL   = (process.env.PAYROLL_EXPENSE_GL   || '').trim();
  const fallbackDeductionGL = (process.env.PAYROLL_DEDUCTION_GL || '').trim();
  const fallbackNetGL       = (process.env.PAYROLL_NET_PAYABLE_GL || '').trim();
  const netCreditAccount    = await readNetAccount(id);

  // Per-employee running totals, used to derive the net-pay credit below. Net pay is NOT a stored
  // payroll column — it is always earnings minus deductions — so the cash leg of the journal has to be
  // synthesized here. Without it the batch posts gross debits against deduction credits only and the
  // ledger is out by exactly the net payroll.
  const perEmp = new Map();
  const empOrder = [];
  const unmapped = [];   // rows we could not post for want of a GL account
  const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

  for (const row of postingRows) {
    const amount   = parseFloat(row.amount || '0');
    if (!amount || amount <= 0) continue;
    if (isNetSalaryColumn(row.col_name, row.salarycomponent_gl)) continue;
    const branch   = row.posting_branch || defaultBranch;
    const currency = systemCurrency;
    // prodRef prefix encodes the side of the journal: BS_ for debits, NS_ for credits.
    // Applies across all GL postings (payroll + medical) so the bank sees one convention.
    const drProdRef = `BS_${id}_${row.employee}`;
    const crProdRef = `NS_${id}_${row.employee}`;
    // The bank's employeeCode is the staff-facing code from employee.employee_id (e.g. EMP001),
    // NOT row.employee — that is the numeric database id.
    const empCode  = row.emp_code || '';

    const key = String(row.employee);
    if (!perEmp.has(key)) {
      perEmp.set(key, {
        empCode, name: row.emp_name, bankAccount: row.bankAccount,
        currency, branch, earnings: 0, deductions: 0,
        drProdRef, crProdRef,
      });
      empOrder.push(key);
    }
    const agg = perEmp.get(key);

    if (row.payment_deduction === 'Deduction') {
      agg.deductions += amount;
      const acct = row.salarycomponent_gl || fallbackDeductionGL;
      if (!acct) { unmapped.push(`${row.col_name} (${row.emp_name})`); continue; }
      creditAccounts.push({ creditAmount: amount, creditAccount: acct, creditCurrency: currency, creditNarration: `${row.col_name} - ${row.emp_name}`, creditProdRef: crProdRef, creditBranch: branch, employeeCode: empCode, payrollColumn: row.col_name || '' });
    } else if (row.payment_deduction === 'Payment') {
      agg.earnings += amount;
      const acct = row.salarycomponent_gl || fallbackExpenseGL;
      if (!acct) { unmapped.push(`${row.col_name} (${row.emp_name})`); continue; }
      debitAccounts.push({ debitAmount: amount, debitAccount: acct, debitCurrency: currency, debitNarration: `${row.col_name} - ${row.emp_name}`, debitProdRef: drProdRef, debitBranch: branch, employeeCode: empCode, payrollColumn: row.col_name || '' });
    }
  }

  // ── Net pay credit — the cash leg, one line per employee ─────────────────────
  // Credited to the run's net pay account when it has one, otherwise to the employee's bank account
  // (PAYROLL_NET_PAYABLE_GL as fallback), so that
  // debits (gross earnings) = credits (deductions + net pay) for every employee.
  const missingNetAccount = [];
  for (const key of empOrder) {
    const agg = perEmp.get(key);
    const net = round2(agg.earnings - agg.deductions);
    if (net === 0) continue;
    if (net < 0) {
      unmapped.push(`negative net pay for ${agg.name} (${net.toFixed(2)})`);
      continue;
    }
    const acct = netCreditAccount || agg.bankAccount || fallbackNetGL;
    if (!acct) { missingNetAccount.push(`${agg.name} (${agg.empCode})`); continue; }
    creditAccounts.push({
      creditAmount: net, creditAccount: acct, creditCurrency: agg.currency,
      // "Net Pay - …" marks an employee's own account in posting errors, which a shared account is not.
      creditNarration: `${netCreditAccount ? 'Net Credit' : 'Net Pay'} - ${agg.name}`, creditProdRef: agg.crProdRef,
      creditBranch: agg.branch, employeeCode: agg.empCode,
      // Net pay is derived (earnings - deductions), not a stored payrollcolumns row, so it carries a
      // fixed label rather than a column name — every line still has the field populated.
      payrollColumn: 'Net Pay',
    });
  }

  const totalDr = round2(debitAccounts.reduce((s, e) => s + e.debitAmount, 0));
  const totalCr = round2(creditAccounts.reduce((s, e) => s + e.creditAmount, 0));
  const diff    = round2(totalDr - totalCr);

  return {
    debitAccounts, creditAccounts, totalDr, totalCr, diff, missingNetAccount, unmapped,
    defaultBranch, systemCurrency, fallbackNetGL, netCreditAccount,
  };
}

// ── GL posting helper (shared by finalize + retry) ───────────────────────────
// `runName` feeds the GL payload's top-level `description`; both callers already have the run row
// loaded, so it is passed in rather than re-queried here.
async function buildAndPostGL(id, req, runName) {
  const { debitAccounts, creditAccounts, totalDr, totalCr, diff, missingNetAccount, unmapped, defaultBranch } =
    await buildGLJournal(id);
  const approvedBy  = req.user?.username || req.user?.email || 'System';
  const referenceNo = `PR${id}${String(Date.now()).slice(-7)}`;

  // ── Balance gate ─────────────────────────────────────────────────────────────
  // An unbalanced batch must never reach the bank: the GL accepts what we send without checking, so a
  // bad payload posts silently and has to be unwound by hand. Fail loudly instead, naming the cause.
  if (Math.abs(diff) > 0.01) {
    const reasons = [];
    if (missingNetAccount.length) reasons.push(`no bank account or PAYROLL_NET_PAYABLE_GL fallback for: ${missingNetAccount.join(', ')}`);
    if (unmapped.length)          reasons.push(`unmapped GL account for: ${unmapped.join(', ')}`);
    const detail = reasons.length ? ` Cause: ${reasons.join('; ')}.` : '';
    const err = new Error(
      `GL posting blocked — journal does not balance. Debits ${totalDr.toFixed(2)} vs credits ${totalCr.toFixed(2)} ` +
      `(difference ${diff.toFixed(2)}).${detail} Nothing was sent to the GL.`,
    );
    err.glImbalance = { totalDr, totalCr, diff, missingNetAccount, unmapped };
    console.error(`[payroll GL] run ${id} imbalanced — DR ${totalDr.toFixed(2)} CR ${totalCr.toFixed(2)} diff ${diff.toFixed(2)}.`);
    throw err;
  }

  // A balanced batch can still have dropped lines (e.g. an unmapped pair that cancels out); surface them.
  if (missingNetAccount.length || unmapped.length) {
    console.warn(`[payroll GL] run ${id} posted with skipped lines:`, { missingNetAccount, unmapped });
  }

  return postToGL({
    approvedBy, referenceNo, debitAccounts, creditAccounts,
    description: runName ? `Salary postings - ${runName}` : 'Salary postings',
    branch:      defaultBranch,
  });
}

// ── Finalize ──────────────────────────────────────────────────────────────────
// POST /payroll/runs/:id/finalize — mark a payroll run as Completed and attempt GL posting via the configured API.
// Sets status to 'GL Failed' (not Completed) when GL posting errors, allowing a retry without re-generating.
const finalizePayroll = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const [run] = await query`${RUNS_SELECT} WHERE pr.id = ${BigInt(id)}`;
  if (!run) return respond.notFound(res, 'Run not found');
  if (run.status === 'Draft')            return respond.badReq(res, 'Generate the payroll before finalizing');
  if (run.status === 'Completed')        return respond.badReq(res, 'Already finalized');
  // Without this a second finalize would post the journal AGAIN under a fresh reference — the run is
  // already sitting in the bank's approval queue, so that is a duplicate payment, not a retry.
  if (run.status === 'Bank Pending')     return respond.badReq(res, 'Already finalized and posted to the bank — awaiting core banking confirmation');
  if (run.status === 'Pending Approval') return respond.badReq(res, 'Approve the payroll before finalizing');
  if (run.status === 'Rejected')         return respond.badReq(res, 'Regenerate the payroll before finalizing');

  let documentRef = null;
  let paymentLog  = null;
  let snapshot    = null;   // report layout frozen the moment the journal is accepted — see below
  // Record-only default: with GL posting switched off no bank is involved, so the run finalizes
  // straight to 'Completed'. The GL-success path below moves it to 'Bank Pending' instead.
  let finalStatus = 'Completed';
  let glError     = null;   // surfaced to the caller so an imbalance is visible, not just logged
  let glInvalid   = null;   // unrecognised accounts, rendered as a table by the UI
  let glImbalance = null;   // debit/credit totals + cause, rendered as a breakdown by the UI

  // ── GL posting ───────────────────────────────────────────────────────────────
  // Skip entirely when payroll postings are switched off (record-only mode) — the run still
  // finalizes to 'Completed', just without any journal posted to the general ledger.
  const glEnabled = await readControlSetting('payroll_payments_enabled', true);
  const _glUrl = glEnabled ? (await getApiConfig()).gl_url : null;
  if (_glUrl) {
    try {
      const result = await buildAndPostGL(id, req, run.name);
      documentRef = result.documentRef;
      paymentLog  = JSON.stringify(result.raw);

      // Freeze the report layout HERE — the instant the journal is accepted, before the status is
      // decided or written. From this moment the run's figures are at the bank, so its report is
      // evidence of what was posted and a later template edit must not rewrite it.
      //
      // Taking it here rather than alongside the status write matters: the snapshot belongs to the
      // posting, not to the status. If anything below this point throws, the journal has still gone
      // to the bank, and the layout it was posted under is already captured.
      //
      // Swallowed on purpose. The journal HAS been posted by this point, so letting a failed
      // snapshot reach the catch below would mark the run 'GL Failed' — and a retry would then post
      // the same journal a second time. Losing the snapshot only means this run keeps resolving its
      // template live, which is the old behaviour; a duplicate payment is unrecoverable.
      try {
        snapshot = await snapshotRunTemplate(id);
      } catch (snapErr) {
        console.error(`[finalize] run ${id}: GL posted but the template snapshot failed — the report will resolve live:`, snapErr.message);
      }

      // The GL accepted the journal — but the core banking system still runs its own approval flow
      // before anyone is paid. Marking this 'Completed' is what used to make an unapproved run
      // indistinguishable from a settled one; it stays pending until the bank says otherwise.
      finalStatus = 'Bank Pending';
      console.log('[finalize] GL posting success, ref:', documentRef);
    } catch (e) {
      const errData = e.glResponse || e.response?.data || e.message;
      console.error('[finalize] GL posting error:', errData);
      glInvalid   = e.glInvalidAccounts ?? null;
      glImbalance = e.glImbalance ?? null;
      paymentLog  = JSON.stringify(e.glImbalance      ? { error: e.message, imbalance: e.glImbalance }
      : e.glInvalidAccounts ? { error: e.message, invalidAccounts: e.glInvalidAccounts }
      : { error: errData });
      finalStatus = 'GL Failed';
      glError     = e.message;
    }
  }

  // See STATUS_SQL: the enum value has to be inlined as a literal, chosen from a closed set.
  // The ?? fallback should never fire; it keeps the expression total rather than able to splice
  // `undefined` into the template.
  const statusSql = STATUS_SQL[finalStatus] ?? STATUS_SQL.Completed;
  // Never overwrite a real reference with NULL — on a failed posting `documentRef` is null, and a
  // blind write would erase a reference the bank already holds.
  const refToStore = documentRef ?? run.document_ref ?? null;

  // Record-only mode (GL posting switched off) never enters the block above, so it has no snapshot
  // yet. The run is still being finalised and will not change again, so freeze its layout too.
  //
  // 'GL Failed' deliberately gets none: that run stays editable and gets retried, so freezing a
  // layout it might still change would be wrong. retryGLPosting snapshots when the retry succeeds.
  if (!snapshot && finalStatus === 'Completed') snapshot = await snapshotRunTemplate(id);
  await exec`
    UPDATE payrollruns SET status=${statusSql}, document_ref=${refToStore}, payment_log=${paymentLog},
      template_snapshot=COALESCE(${snapshot}, template_snapshot),
      finalized_at=NOW(), updated_at=NOW() WHERE id=${BigInt(id)}`;
  await logAudit(id, 'finalize', req, { documentRef, status: finalStatus });
  logActivity({ module: 'Payroll', action: 'finalize', entityId: String(id), entityName: run.name, ...fromReq(req), details: { documentRef, status: finalStatus } });
  // Record-only finalisation goes straight to 'Completed' (a GL-posted run completes later, on bank
  // confirmation — see applyBankConfirmation).
  if (finalStatus === 'Completed') queuePayslipEmails(id);
  const rows = await query`${RUNS_SELECT} WHERE pr.id = ${BigInt(id)}`;
  await attachTemplateIds(rows);
  // Do not say "finalized" flatly on the GL-success path: the money has not moved until the core
  // banking system approves, and overstating that here is the whole problem being fixed.
  const okMessage = finalStatus === 'Bank Pending'
    ? 'Payroll finalized and posted to the bank — awaiting core banking confirmation'
    : 'Payroll finalized';
  respond.ok(
    res,
    glError ? `Payroll finalized, but GL posting failed. ${glError}` : okMessage,
    rows[0] ? { ...rows[0], glError, glInvalidAccounts: glInvalid, glImbalance } : null,
  );
});

// ── Retry GL posting (for GL Failed runs) ────────────────────────────────────
// POST /payroll/runs/:id/retry-gl — re-attempt GL posting for a 'GL Failed' run. On success the run
// moves to 'Bank Pending' (not 'Completed'): a successful retry is in exactly the same position as a
// successful first finalize — the journal is with the bank, awaiting its approval.
const retryGLPosting = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const [run] = await query`${RUNS_SELECT} WHERE pr.id = ${BigInt(id)}`;
  if (!run) return respond.notFound(res, 'Run not found');
  if (run.status !== 'GL Failed') return respond.badReq(res, 'Only a GL Failed run can retry GL posting');
  // A reference means a batch already went to the bank under it. Retrying would send a second batch
  // against a spent reference, so refuse and let the operator raise a new run instead.
  if (run.document_ref) {
    return respond.badReq(res,
      `This payroll was already posted to the GL (reference ${run.document_ref}). Create a new payroll run instead of retrying this one.`);
  }
  if (!(await readControlSetting('payroll_payments_enabled', true))) return respond.badReq(res, 'Payroll GL posting is disabled in settings');
  if (!(await getApiConfig()).gl_url) return respond.badReq(res, 'GL API URL not configured');

  try {
    const result = await buildAndPostGL(id, req, run.name);
    // Freeze the layout the instant the journal is accepted, before the status is written — same
    // rule as finalize. The snapshot belongs to the posting, not to the status change. The finalize
    // path deliberately skipped it while this run was still 'GL Failed' and retryable.
    //
    // Swallowed for the same reason as finalize: the journal is already posted, so a failed
    // snapshot must not send this run back down the failure path and invite a second posting.
    let snapshot = null;
    try {
      snapshot = await snapshotRunTemplate(id);
    } catch (snapErr) {
      console.error(`[gl retry] run ${id}: GL posted but the template snapshot failed — the report will resolve live:`, snapErr.message);
    }
    await exec`
      UPDATE payrollruns SET status='Bank Pending', document_ref=${result.documentRef}, payment_log=${JSON.stringify(result.raw)},
        template_snapshot=COALESCE(${snapshot}, template_snapshot),
        updated_at=NOW() WHERE id=${BigInt(id)}`;
    logActivity({ module: 'Payroll', action: 'gl_retry_success', entityId: String(id), entityName: run.name, ...fromReq(req), details: { documentRef: result.documentRef } });
    const rows = await query`${RUNS_SELECT} WHERE pr.id = ${BigInt(id)}`;
    await attachTemplateIds(rows);
    respond.ok(res, 'GL posted — awaiting core banking confirmation', rows[0] || null);
  } catch (e) {
    const errData = e.glResponse || e.response?.data || e.message;
    console.error('[gl retry] error:', errData);
    const logJson = JSON.stringify(e.glImbalance      ? { error: e.message, imbalance: e.glImbalance }
      : e.glInvalidAccounts ? { error: e.message, invalidAccounts: e.glInvalidAccounts }
      : { error: errData });
    await exec`UPDATE payrollruns SET payment_log=${logJson}, updated_at=NOW() WHERE id=${BigInt(id)}`;
    const rows = await query`${RUNS_SELECT} WHERE pr.id = ${BigInt(id)}`;
    await attachTemplateIds(rows);
    respond.ok(res, `GL posting failed. ${e.message}`,
      rows[0] ? {
        ...rows[0], glError: e.message,
        glInvalidAccounts: e.glInvalidAccounts ?? null,
        glImbalance:       e.glImbalance ?? null,
      } : null);
  }
});

// ── Multi-stage approval flow ─────────────────────────────────────────────────
// The flow is a global config (an ordered list of stages, each approved by a role OR a specific user),
// stored as the `payroll_approval_flow` app-control (JSON). When a run is submitted it is snapshotted
// into payrollrun_stages so editing the flow can't corrupt an in-flight run; the "current" stage is the
// lowest stage_order still Pending. With no flow configured, approval stays single-stage (legacy).

/** Read + normalise the configured approval flow (array; [] when unset/invalid). */
async function readApprovalFlow() {
  const rows = await query`SELECT value FROM settings WHERE name='payroll_approval_flow' AND category='app_controls' LIMIT 1`.catch(() => []);
  if (!rows[0]?.value) return [];
  try {
    const arr = JSON.parse(rows[0].value);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter(s => s && String(s.name || '').trim() && (s.approverType === 'role' || s.approverType === 'user') && s.approverId != null && String(s.approverId).trim() !== '')
      .map(s => ({ name: String(s.name).trim(), approverType: s.approverType, approverId: String(s.approverId), approverLabel: s.approverLabel != null ? String(s.approverLabel) : null }));
  } catch { return []; }
}

/** Does the signed-in user satisfy a stage? role → they hold that role; user → they ARE that user. */
function actorMatchesStage(req, stage) {
  const type = stage.approver_type ?? stage.approverType;
  const idv = stage.approver_id ?? stage.approverId;
  const label = stage.approver_label ?? stage.approverLabel;
  if (type === 'user') return String(req.user?.id ?? '') === String(idv);
  if (type === 'role') {
    const roles = (req.user?.roles || []).map(String);
    return roles.includes(String(label)) || roles.includes(String(idv));
  }
  return false;
}

/**
 * May this actor act on the run's approval at all? Being named as the current stage's approver grants
 * authority for THIS run even without the blanket `approve_payroll` permission — that is the whole point
 * of assigning specific people/roles per stage. Blanket approvers can always act (they cover the no-flow
 * single-stage path and any stage). `currentStage` is the lowest-order Pending stage, or null when there
 * is no configured flow.
 */
function canActOnApproval(req, currentStage) {
  if ((req.user?.permissions || []).includes('approve_payroll')) return true;
  return currentStage ? actorMatchesStage(req, currentStage) : false;
}

/** Notify a stage's approver(s): a user stage pings that user; a role stage pings all payroll approvers. */
function notifyStageApprovers(stage, runName, req) {
  const type = stage.approver_type ?? stage.approverType;
  const idv = stage.approver_id ?? stage.approverId;
  const stageName = stage.stage_name ?? stage.name;
  // Action stays 'Payroll' — the client redirects to Central Approval automatically when the
  // recipient cannot open the Payroll module (see navigate() in App.tsx), so users who DO have
  // payroll access still land on the richer Payroll screen.
  const payload = { message: `Payroll run "${runName}" awaits your approval (${stageName})`, action: 'Payroll', type: 'payroll', fromUser: req.user?.id };
  if (type === 'user' && idv) notifyUser(idv, payload);
  else notifyUsersWithRole(idv, payload, req.user?.id, stage.approver_label ?? stage.approverLabel);
}

// GET /payroll/approval-flow — the configured stages (empty array when none set).
const getApprovalFlow = asyncHandler(async (_req, res) => {
  respond.ok(res, 'Approval flow retrieved', await readApprovalFlow());
});

// PUT /payroll/approval-flow — replace the flow. Body: { stages: [{ name, approverType, approverId, approverLabel? }] }
const saveApprovalFlow = asyncHandler(async (req, res) => {
  const input = Array.isArray(req.body?.stages) ? req.body.stages : [];
  const clean = [];
  for (const s of input) {
    const name = String(s?.name ?? '').trim();
    const approverType = s?.approverType === 'user' ? 'user' : s?.approverType === 'role' ? 'role' : null;
    const approverId = s?.approverId != null && String(s.approverId).trim() !== '' ? String(s.approverId).trim() : null;
    if (!name) return respond.badReq(res, 'Every stage needs a name');
    if (!approverType) return respond.badReq(res, `Stage "${name}" needs an approver type (role or user)`);
    if (!approverId) return respond.badReq(res, `Stage "${name}" needs an approver`);
    clean.push({ name, approverType, approverId, approverLabel: s?.approverLabel != null ? String(s.approverLabel) : null });
  }
  await upsertSetting(null, 'payroll_approval_flow', 'app_controls', JSON.stringify(clean));
  logActivity({ module: 'Payroll', action: 'save_approval_flow', entityName: `${clean.length} stage(s)`, ...fromReq(req) });
  respond.ok(res, 'Approval flow saved', clean);
});

// GET /payroll/runs/:id/stages — a run's stage snapshot + per-stage progress.
const getRunStages = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const stages = await query`
    SELECT id, stage_order, stage_name, approver_type, approver_id, approver_label, status, acted_by, acted_at, comment
    FROM payrollrun_stages WHERE run_id = ${BigInt(id)} ORDER BY stage_order ASC`;
  respond.ok(res, 'Run stages retrieved', stages);
});

// ── Approval workflow ─────────────────────────────────────────────────────────
// POST /payroll/runs/:id/submit — move a Processing run to 'Pending Approval' for sign-off before finalization.
const submitPayroll = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const [run] = await query`SELECT status, name FROM payrollruns WHERE id = ${BigInt(id)}`;
  if (!run) return respond.notFound(res, 'Run not found');
  if (run.status !== 'Processing') return respond.badReq(res, 'Only a Processing run can be submitted for approval');
  const userId = req.user?.id ? BigInt(req.user.id) : null;

  // Snapshot the configured multi-stage flow onto this run (all Pending). No flow → single-stage.
  const flow = await readApprovalFlow();
  await exec`DELETE FROM payrollrun_stages WHERE run_id = ${BigInt(id)}`;
  for (let i = 0; i < flow.length; i++) {
    const st = flow[i];
    await exec`
      INSERT INTO payrollrun_stages (run_id, stage_order, stage_name, approver_type, approver_id, approver_label, status)
       VALUES (${BigInt(id)}, ${i}, ${st.name}, ${st.approverType}, ${String(st.approverId)}, ${st.approverLabel}, 'Pending')`;
  }

  await exec`UPDATE payrollruns SET status='Pending Approval', submitted_by=${userId}, approved_by=NULL, approved_at=NULL, updated_at=NOW() WHERE id=${BigInt(id)}`;
  await logAudit(id, 'submit', req);
  logActivity({ module: 'Payroll', action: 'submit', entityId: String(id), entityName: run.name, ...fromReq(req) });

  if (flow.length) notifyStageApprovers(flow[0], run.name, req);
  else notifyUsersWithPermission('approve_payroll', { message: 'A payroll run awaits your approval', action: 'Payroll', type: 'payroll', fromUser: req.user?.id }, req.user?.id);

  const rows = await query`${RUNS_SELECT} WHERE pr.id = ${BigInt(id)}`;
  await attachTemplateIds(rows);
  respond.ok(res, 'Submitted for approval', rows[0] || null);
});

// POST /payroll/runs/:id/approve — approve the current approval stage; when the last stage clears,
// the run transitions to 'Approved'. With no configured flow it stays single-stage (one approval).
const approvePayroll = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const [run] = await query`SELECT status, submitted_by, name FROM payrollruns WHERE id = ${BigInt(id)}`;
  if (!run) return respond.notFound(res, 'Run not found');
  if (run.status !== 'Pending Approval') return respond.badReq(res, 'Run is not pending approval');

  const userId = req.user?.id ? BigInt(req.user.id) : null;
  const stages = await query`
    SELECT id, stage_order, stage_name, approver_type, approver_id, approver_label, status
    FROM payrollrun_stages WHERE run_id = ${BigInt(id)} ORDER BY stage_order ASC`;
  const pending = stages.filter(st => st.status === 'Pending');

  // Authority: the route is no longer permission-guarded, so gate here — a blanket `approve_payroll`
  // holder, or the current stage's assigned approver, may act. Everyone else is denied.
  if (!canActOnApproval(req, pending[0] || null))
    return respond.forbidden(res, 'You are not authorised to approve this payroll run');

  // Self-approval guard: the user who submitted the run may approve only when the control is on.
  if (String(run.submitted_by ?? '') === String(req.user?.id ?? '')) {
    if (!(await readControlSetting('approval_payroll_self', false)))
      return respond.forbidden(res, 'Self-approval is disabled — a different approver must review this payroll run');
  }

  if (pending.length) {
    // ── multi-stage ──
    const stage = pending[0]; // current stage = lowest-order Pending
    if (!actorMatchesStage(req, stage)) {
      const who = stage.approver_label || (stage.approver_type === 'user' ? 'the assigned approver' : 'the assigned role');
      return respond.forbidden(res, `Only ${who} can approve the "${stage.stage_name}" stage`);
    }
    await exec`UPDATE payrollrun_stages SET status='Approved', acted_by=${userId}, acted_at=NOW(), comment=${req.body?.comment?.trim() || null} WHERE id=${BigInt(stage.id)}`;
    await logAudit(id, 'approve_stage', req, { stage: stage.stage_name });

    if (pending.length > 1) {
      // more stages remain — advance, keep the run Pending Approval
      notifyStageApprovers(pending[1], run.name, req);
      logActivity({ module: 'Payroll', action: 'approve_stage', entityId: String(id), entityName: run.name, details: { stage: stage.stage_name }, ...fromReq(req) });
      const rows = await query`${RUNS_SELECT} WHERE pr.id = ${BigInt(id)}`;
      await attachTemplateIds(rows);
      return respond.ok(res, `"${stage.stage_name}" approved — awaiting the next stage`, rows[0] || null);
    }
    // last stage cleared → final approval below
  }

  await exec`UPDATE payrollruns SET status='Approved', approved_by=${userId}, approved_at=NOW(), updated_at=NOW() WHERE id=${BigInt(id)}`;
  await logAudit(id, 'approve', req);
  logActivity({ module: 'Payroll', action: 'approve', entityId: String(id), entityName: run.name, ...fromReq(req) });
  if (run.submitted_by && String(run.submitted_by) !== String(req.user?.id ?? '')) {
    notifyUser(run.submitted_by, { message: 'Your payroll run was fully approved', action: 'Payroll', type: 'payroll', fromUser: req.user?.id });
  }
  const rows = await query`${RUNS_SELECT} WHERE pr.id = ${BigInt(id)}`;
  await attachTemplateIds(rows);
  respond.ok(res, 'Payroll approved', rows[0] || null);
});

// POST /payroll/runs/:id/reject — reject the run at its current stage (with an optional reason) and send
// it back for regeneration. In a multi-stage flow only the current stage's approver may reject.
const rejectPayroll = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { reason } = req.body;
  const [run] = await query`SELECT status, submitted_by, name FROM payrollruns WHERE id = ${BigInt(id)}`;
  if (!run) return respond.notFound(res, 'Run not found');
  if (run.status !== 'Pending Approval') return respond.badReq(res, 'Run is not pending approval');

  const stages = await query`
    SELECT id, stage_name, approver_type, approver_id, approver_label, status
    FROM payrollrun_stages WHERE run_id = ${BigInt(id)} AND status='Pending' ORDER BY stage_order ASC`;
  const current = stages[0];

  // Authority: route is no longer permission-guarded — allow a blanket approver or the current stage's
  // assigned approver; deny everyone else.
  if (!canActOnApproval(req, current || null))
    return respond.forbidden(res, 'You are not authorised to reject this payroll run');

  if (current) {
    if (!actorMatchesStage(req, current)) {
      const who = current.approver_label || (current.approver_type === 'user' ? 'the assigned approver' : 'the assigned role');
      return respond.forbidden(res, `Only ${who} can act on the "${current.stage_name}" stage`);
    }
    const userId = req.user?.id ? BigInt(req.user.id) : null;
    await exec`UPDATE payrollrun_stages SET status='Rejected', acted_by=${userId}, acted_at=NOW(), comment=${reason?.trim() || null} WHERE id=${BigInt(current.id)}`;
  }

  await exec`UPDATE payrollruns SET status='Rejected', rejection_reason=${reason?.trim() || null}, updated_at=NOW() WHERE id=${BigInt(id)}`;
  await logAudit(id, 'reject', req, { reason: reason?.trim() || null, stage: current?.stage_name });
  if (run.submitted_by && String(run.submitted_by) !== String(req.user?.id ?? '')) {
    notifyUser(run.submitted_by, { message: `Your payroll run was rejected${reason?.trim() ? ': ' + reason.trim() : ''}`, action: 'Payroll', type: 'payroll', fromUser: req.user?.id });
  }
  logActivity({ module: 'Payroll', action: 'reject', entityId: String(id), entityName: run.name, details: { reason: reason?.trim() || null }, ...fromReq(req) });
  const rows = await query`${RUNS_SELECT} WHERE pr.id = ${BigInt(id)}`;
  await attachTemplateIds(rows);
  respond.ok(res, 'Payroll rejected', rows[0] || null);
});

// ── Audit log ─────────────────────────────────────────────────────────────────
// GET /payroll/runs/:id/audit — retrieve the chronological audit trail of all actions taken on a payroll run.
const getPayrollAudit = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const entries = await query`
    SELECT id, run_id, action, user_id, user_name, details, created_at FROM payrollrunaudit WHERE run_id = ${BigInt(id)} ORDER BY created_at ASC`;
  respond.ok(res, 'Audit log retrieved', entries);
});

// POST /payroll/runs/:id/duplicate — copy a run's config (frequency, dates, group) into a new Draft run
// named "<original> (Copy)", without copying the payroll data.
const duplicatePayrollRun = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const [run] = await query`${RUNS_SELECT} WHERE pr.id = ${BigInt(id)}`;
  if (!run) return respond.notFound(res, 'Run not found');
  // The column list is copied too: a duplicate must calculate the same columns as its source, or
  // its net pay drifts (it would fall back to every enabled column in the group).
  await exec`
    INSERT INTO payrollruns (name, pay_frequency, date_start, date_end, deduction_group, payment_type_id, status, columns)
     VALUES (${`${run.name} (Copy)`}, ${run.pay_frequency ? parseInt(run.pay_frequency) : null},
             ${toDate(run.date_start)}, ${toDate(run.date_end)},
             ${run.deduction_group ? BigInt(run.deduction_group) : null}, ${run.payment_type_id ? BigInt(run.payment_type_id) : null}, 'Draft',
             ${run.columns ?? null})`;
  const rows = await query`${RUNS_SELECT} ORDER BY pr.id DESC LIMIT 1`;
  // …and the chosen report template, for the same reason.
  const [source] = await attachTemplateIds([{ id }]);
  if (rows[0] && source.template_id) {
    await exec`UPDATE payrollruns SET template_id = ${BigInt(source.template_id)} WHERE id = ${BigInt(rows[0].id)}`;
  }
  if (rows[0] && source.net_credit_account) {
    await exec`UPDATE payrollruns SET net_credit_account = ${source.net_credit_account} WHERE id = ${BigInt(rows[0].id)}`;
  }
  await attachTemplateIds(rows[0]);
  logActivity({ module: 'Payroll', action: 'duplicate_run', entityId: String(id), entityName: run.name, ...fromReq(req) });
  respond.created(res, 'Run duplicated', rows[0] || null);
});

// ── Core banking rejection callback ──────────────────────────────────────────
// POST /payroll/runs/rejection
//
// Once a run is finalized its journal is posted to the core banking system, where it goes through a
// SECOND approval flow outside this application. When the bank rejects it, their system calls this
// endpoint so the run stops showing as Completed here — otherwise HR believes staff were paid.
//
// The run is identified by the GL reference the bank was given (payrollruns.document_ref), because
// that is the only identifier both systems share. `employeeId` is optional and purely informational:
// a rejection applies to the whole batch, but the bank often knows which line caused it, and
// recording that saves HR working it out. It is stored in the reason and the audit trail, never used
// to select the run.
//
// Despite the path, the bank calls this for EVERY posting it rejects. A reference that is not a payroll
// run is handed to helpers/glBankRejection.js, which puts the medical / leave allowance / out of
// station / end of service record back into its module's retryable GL Failed state.
//
// Authenticated with the shared API key only (no x-employee-id) — the caller is a server, not a
// person. See middleware/mobileAuth.js `apiKeyOnly`.
const rejectPayrollFromBank = asyncHandler(async (req, res) => {
  const reference  = String(req.body?.reference ?? '').trim();
  const reason     = String(req.body?.reason ?? '').trim();
  const employeeId = req.body?.employeeId != null ? String(req.body.employeeId).trim() : '';

  if (!reference) return respond.badReq(res, 'reference is required (the GL document reference for the posting)');
  if (!reason)    return respond.badReq(res, 'reason is required');

  // Resolve the employee for the audit note only; an unknown code is not an error.
  let employeeNote = null;
  if (employeeId) {
    const [emp] = await query`
      SELECT employee_id, TRIM(CONCAT(COALESCE(firstName,''), ' ', COALESCE(lastName,''))) AS name
      FROM employee WHERE employee_id = ${employeeId} OR CAST(id AS CHAR) = ${employeeId} LIMIT 1`
      .catch(() => []);
    employeeNote = emp ? `${emp.name} (${emp.employee_id})` : employeeId;
  }

  const [run] = await query`${RUNS_SELECT} WHERE pr.document_ref = ${reference} LIMIT 1`;
  if (!run) {
    // The bank sends every rejection here, whichever module posted it — medical, leave allowance,
    // out of station, end of service. Those records go back to their own retryable GL Failed state.
    const other = await rejectNonPayrollPosting(reference, { reason, employeeNote, req });
    if (!other) return respond.notFound(res, `No GL posting found for reference "${reference}"`);
    if (other.code === 'conflict') return respond.badReq(res, other.message);
    return respond.ok(res, other.message, other.data);
  }

  // Already rejected → succeed without changing anything. A callback can be retried or delivered
  // twice, and the second delivery must not look like a failure to the bank.
  if (run.status === 'Rejected') {
    return respond.ok(res, 'Payroll run was already rejected', {
      id: String(run.id), name: run.name, reference, status: run.status,
      rejection_reason: run.rejection_reason ?? null,
    });
  }

  // Only a run that actually reached the bank can be rejected by the bank. Anything else means the
  // reference is stale or the call is out of order, and silently rewriting a Draft would be worse
  // than refusing.
  //
  // 'Bank Pending' is the normal case (posted, awaiting the bank's approval). 'Completed' is still
  // accepted: the bank may report a reversal for a run it already confirmed.
  if (run.status !== 'Bank Pending' && run.status !== 'Completed') {
    return respond.badReq(res,
      `Payroll run "${run.name}" is ${run.status}, not Bank Pending or Completed — only a run that has been posted to the core banking system can be rejected by it`);
  }

  const fullReason = employeeNote
    ? `Rejected by core banking for ${employeeNote}: ${reason}`
    : `Rejected by core banking: ${reason}`;

  // Clear any confirmation stamp: the bank can reject a run it previously confirmed, and leaving
  // bank_confirmed_at set would leave the row claiming both "paid on <date>" and "Rejected".
  // document_ref and payment_log are deliberately kept — the money did reach the bank, and the UI
  // shows the reference as "Previously GL Posted" for reconciliation.
  await exec`
    UPDATE payrollruns SET status='Rejected', rejection_reason=${fullReason},
           bank_confirmed_at=NULL, bank_confirmed_by=NULL, updated_at=NOW()
     WHERE id=${BigInt(run.id)}`;

  await logAudit(run.id, 'bank_rejection', req, { reference, employeeId: employeeId || null, reason });
  logActivity({
    module: 'Payroll', action: 'bank_rejection', entityId: String(run.id), entityName: run.name,
    userName: 'Core Banking', ip: req.headers['x-forwarded-for']?.split(',')[0]?.trim() ?? req.socket?.remoteAddress ?? null,
    details: { reference, employeeId: employeeId || null, reason },
  });

  // Tell the people who can act on it. Without this the run silently flips to Rejected and nobody
  // finds out until someone opens the payroll screen.
  notifyUsersWithPermission('process_payroll', {
    message: `Core banking rejected "${run.name}": ${reason}`,
    action: 'Payroll', type: 'payroll',
  }).catch(() => {});

  respond.ok(res, 'Payroll run rejected', {
    id: String(run.id), name: run.name, reference, status: 'Rejected', rejection_reason: fullReason,
  });
});

// ── Payment confirmation (shared by the bank callback and the manual action) ─
/**
 * Mark a 'Bank Pending' run as paid.
 *
 * Shared so the API callback and the manual "Mark as Paid" can never drift apart — they differ only
 * in who is asserting the payment, which is exactly what `confirmedBy` records:
 *   null    → the core banking system called the confirmation endpoint
 *   user id → a person clicked "Mark as Paid"
 * That difference is preserved in the data (bank_confirmed_by) and in the audit action, because a
 * manual mark is a human assertion rather than a signal from the bank.
 *
 * `rejection_reason` is cleared: a run that was rejected, regenerated, re-posted and then confirmed
 * must not keep showing the old reason.
 */
/**
 * Queue a just-completed run's payslips for emailing, in the background.
 *
 * Deliberately NOT awaited by callers: completing a run must never wait on, or fail because of,
 * email. enqueueRunPayslips() only inserts queue rows and never throws; it no-ops unless the
 * "Email payslips when a payroll run is completed" control is on. The worker is nudged right away
 * so payslips go out promptly instead of at the next minute tick.
 */
function queuePayslipEmails(runId) {
  // Mobile "payslip ready" push rides the same trigger — independent of the email control.
  require('../helpers/mobilePush').pushPayslips(runId);
  const mailer = require('../helpers/payslipMailer');
  mailer.enqueueRunPayslips(runId)
    .then((r) => { if (r.queued) return mailer.processQueue(); })
    .catch((err) => console.error(`[payslip-mail] background queue for run ${runId} failed:`, err.message));
}

// GET /payroll/runs/:id/payslip-emails — delivery status of the run's payslip emails.
const getPayslipEmailStatus = asyncHandler(async (req, res) => {
  const { runSummary } = require('../helpers/payslipMailer');
  respond.ok(res, 'Payslip email status', await runSummary(req.params.id));
});

// POST /payroll/runs/:id/payslip-emails/retry — re-queue the run's failed payslip emails.
// Also enqueues the run if it never was (e.g. the setting was switched on after it completed);
// rows already sent are never touched, so this cannot email anyone twice.
const retryPayslipEmails = asyncHandler(async (req, res) => {
  const mailer = require('../helpers/payslipMailer');
  if (!(await mailer.isEnabled())) {
    return respond.badReq(res, 'Payslip emails are switched off (Settings → Controls → Payroll).');
  }
  const [run] = await query`SELECT id, name, status FROM payrollruns WHERE id = ${BigInt(req.params.id)} LIMIT 1`;
  if (!run) return respond.notFound(res, 'Payroll run not found');
  if (run.status !== 'Completed') return respond.badReq(res, 'Payslips are only emailed for completed payroll runs');

  const requeued = await mailer.retryFailed(run.id);
  const added = await mailer.enqueueRunPayslips(run.id);
  logActivity({ module: 'Payroll', action: 'payslip_email_retry', entityId: String(run.id), entityName: run.name,
    ...fromReq(req), details: { requeued, newlyQueued: added.queued } });
  mailer.processQueue().catch(() => {});
  respond.ok(res, `${requeued + added.queued} payslip email(s) queued`, { requeued, queued: added.queued });
});

async function applyBankConfirmation(run, { confirmedBy, note, req, source }) {
  const by = confirmedBy != null ? BigInt(confirmedBy) : null;
  await exec`
    UPDATE payrollruns
       SET status='Completed', rejection_reason=NULL,
           bank_confirmed_at=NOW(), bank_confirmed_by=${by}, updated_at=NOW()
     WHERE id=${BigInt(run.id)}`;

  // Both ways a posted run becomes 'Completed' — the bank's callback and "Mark as Paid" — pass here.
  queuePayslipEmails(run.id);

  const action = source === 'manual' ? 'bank_confirmation_manual' : 'bank_confirmation';
  await logAudit(run.id, action, req, { reference: run.document_ref ?? null, note: note || null });
  logActivity({
    module: 'Payroll', action, entityId: String(run.id), entityName: run.name,
    // The bank callback has no user to attribute to; the manual path uses the real actor.
    ...(source === 'manual'
      ? fromReq(req)
      : {
          userName: 'Core Banking',
          ip: req.headers['x-forwarded-for']?.split(',')[0]?.trim() ?? req.socket?.remoteAddress ?? null,
        }),
    details: { reference: run.document_ref ?? null, note: note || null },
  });

  notifyUsersWithPermission('process_payroll', {
    message: source === 'manual'
      ? `"${run.name}" was manually marked as paid`
      : `Core banking confirmed payment for "${run.name}"`,
    action: 'Payroll', type: 'payroll',
  }).catch(() => {});
}

// ── Core banking confirmation callback ───────────────────────────────────────
// POST /payroll/runs/confirmation — the counterpart to rejectPayrollFromBank.
//
// finalizePayroll leaves a run at 'Bank Pending': the GL accepted the journal, but the core banking
// system then runs its own approval flow outside this application. This callback is how that flow
// reports success. Without it a disbursement produces no signal at all, and a run the bank silently
// never approved looks identical to one that was paid.
//
// Authenticated with the shared API key only (no x-employee-id) — the caller is a server, not a
// person. See middleware/mobileAuth.js `apiKeyOnly`.
const confirmPayrollFromBank = asyncHandler(async (req, res) => {
  const reference = String(req.body?.reference ?? '').trim();
  const note      = req.body?.note != null ? String(req.body.note).trim() : '';

  if (!reference) return respond.badReq(res, 'reference is required (the GL document reference for the posting)');

  const [run] = await query`${RUNS_SELECT} WHERE pr.document_ref = ${reference} LIMIT 1`;
  if (!run) {
    // Non-payroll postings (medical, leave allowance, out of station, end of service) are marked paid
    // the moment the GL accepts them and have no Bank Pending stage, so a confirmation needs no
    // change — but it must still succeed, or the bank's procedure raises an error for a valid posting.
    const other = await findNonPayrollPosting(reference);
    if (!other) {
      // Same rule as a rejected payroll run: once rejected, the reference has left the bank's approval
      // tray, so a later confirmation means the two systems disagree — say so rather than 404.
      const rejected = await findRejectedPosting(reference);
      if (rejected) {
        return respond.badReq(res,
          `${rejected.target.label} "${await rejected.target.name(rejected.row)}" was rejected by core banking under this reference and is ${rejected.target.failedStatus} — it cannot be confirmed`);
      }
      return respond.notFound(res, `No GL posting found for reference "${reference}"`);
    }
    return respond.ok(res, `${other.target.label} posting confirmed`, {
      module: other.target.module, moduleLabel: other.target.label, id: String(other.row.rec_id),
      reference, status: String(other.row.status),
    });
  }

  // Already confirmed → succeed without changing anything. A callback can be retried or delivered
  // twice, and the second delivery must not look like a failure to the bank. Deliberately does not
  // re-fire the audit/activity/notification side effects.
  if (run.status === 'Completed') {
    return respond.ok(res, 'Payroll run was already confirmed', {
      id: String(run.id), name: run.name, reference, status: run.status,
      bank_confirmed_at: run.bank_confirmed_at ?? null,
    });
  }

  // A confirmation for a run that is not awaiting the bank means the two systems disagree. Once a run
  // is rejected the reference leaves the bank's approval tray, so a later confirmation cannot
  // legitimately arrive — surface that rather than silently overwriting the rejection.
  if (run.status !== 'Bank Pending') {
    return respond.badReq(res,
      `Payroll run "${run.name}" is ${run.status}, not Bank Pending — only a run awaiting core banking confirmation can be confirmed`);
  }

  await applyBankConfirmation(run, { confirmedBy: null, note, req, source: 'bank' });

  const rows = await query`${RUNS_SELECT} WHERE pr.id = ${BigInt(run.id)}`;
  respond.ok(res, 'Payroll run confirmed', {
    id: String(run.id), name: run.name, reference, status: 'Completed',
    bank_confirmed_at: rows[0]?.bank_confirmed_at ?? null,
  });
});

// ── Manual payment confirmation ──────────────────────────────────────────────
// POST /payroll/runs/:id/confirm-payment
//
// The escape hatch for when the bank's callback never arrives (their system does not implement it
// yet, or a delivery was lost). Without this a run would sit at 'Bank Pending' forever.
//
// This is an assertion by a person, not evidence from the bank — so it is gated on approve_payroll,
// recorded under a distinct audit action, and stamped with bank_confirmed_by so it stays
// distinguishable from a real confirmation for ever after.
const confirmPayrollManually = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const note   = req.body?.note != null ? String(req.body.note).trim() : '';

  const [run] = await query`${RUNS_SELECT} WHERE pr.id = ${BigInt(id)}`;
  if (!run) return respond.notFound(res, 'Run not found');

  if (run.status === 'Completed') return respond.badReq(res, 'This payroll run is already confirmed as paid');
  if (run.status !== 'Bank Pending') {
    return respond.badReq(res,
      `Payroll run "${run.name}" is ${run.status}, not Bank Pending — only a run that has been posted to the bank can be marked as paid`);
  }

  await applyBankConfirmation(run, { confirmedBy: req.user?.id ?? null, note, req, source: 'manual' });

  const rows = await query`${RUNS_SELECT} WHERE pr.id = ${BigInt(id)}`;
  await attachTemplateIds(rows);
  respond.ok(res, 'Payroll run marked as paid', rows[0] || null);
});

// ── NASSIT report ─────────────────────────────────────────────────────────────
// Which payroll columns feed the report, matched BY NAME because each staff group has its own copy
// (Permanent, Contract, MGT, SNR MGT, UTB) and new groups follow the same naming:
//   basic    — "Basic Salary", "Basic UTB"
//   employee — "NASSIT (5%) - Permanent", "NASSIT (5%) UTB", …       (5% deducted from staff)
//   employer — "NASSIT 10% (Payt) - Perm", "NASSIT 10% (Payt) UTB", … (10% paid by the bank)
// The employer 10% also appears as a "(Deduc)" column that offsets the payment; only "(Payt)" is
// read, or the employer share would be counted twice.
const NASSIT_COLUMNS = {
  basic:    /^basic\s+(salary|utb)$/i,
  employee: /^nassit\s*\(5%\)/i,
  employer: /^nassit\s*10%\s*\(payt\)/i,
};

// The employee's NASSIT number for reports. nassit_num is filled only by the migration; the employee
// form's SSN field saves to ssn_num, which holds the same number, so it is the fallback.
const EMPLOYEE_NASSIT_SQL = Prisma.sql`COALESCE(NULLIF(TRIM(e.nassit_num), ''), NULLIF(TRIM(e.ssn_num), ''))`;

// GET /payroll/runs/:id/nassit-report — per-employee NASSIT contributions for a COMPLETED run:
// staff ID, names, NASSIT number, basic salary, employee 5%, employer 10% and the total remitted.
const getNassitReport = asyncHandler(async (req, res) => {
  const id = BigInt(req.params.id);
  const [run] = await query`SELECT id, name, status, date_start, date_end FROM payrollruns WHERE id = ${id} LIMIT 1`;
  if (!run) return respond.notFound(res, 'Payroll run not found');
  if (run.status !== 'Completed') {
    return respond.badReq(res, `The NASSIT report is only available for completed payroll runs (this run is ${run.status})`);
  }

  // Names aliased to lowercase keys — Postgres returns unquoted mixed-case columns lowercased.
  // NOT `staff_id`: pgKeyMap renames that key to `Staff_ID` (a legacy model's field), so it read as empty.
  const cells = await query`
    SELECT pd.employee, pd.amount, pc.name AS col,
           e.employee_id AS staff_code, e.firstName AS first_name, e.middleName AS middle_name,
           e.lastName AS last_name, ${EMPLOYEE_NASSIT_SQL} AS nassit_num
    FROM   payrolldata pd
    JOIN   payrollcolumns pc ON pc.id = pd.payroll_item
    JOIN   employee e        ON e.id  = pd.employee
    WHERE  pd.payroll = ${id}`;

  const kindOf = (name) => Object.keys(NASSIT_COLUMNS).find(k => NASSIT_COLUMNS[k].test(String(name ?? '').trim()));
  const used = { basic: new Set(), employee: new Set(), employer: new Set() };
  const byEmp = new Map();
  for (const c of cells) {
    const kind = kindOf(c.col);
    if (!kind) continue;
    used[kind].add(c.col);
    const key = String(c.employee);
    if (!byEmp.has(key)) {
      byEmp.set(key, {
        staff_id: c.staff_code ?? '', nassit_num: (c.nassit_num ?? '').trim(),
        // Legacy names carry stray padding ("  KABBA "); trim and collapse inner runs of spaces.
        first_name:  String(c.first_name  ?? '').replace(/\s+/g, ' ').trim(),
        middle_name: String(c.middle_name ?? '').replace(/\s+/g, ' ').trim(),
        last_name:   String(c.last_name   ?? '').replace(/\s+/g, ' ').trim(),
        basic: 0, employee: 0, employer: 0,
      });
    }
    byEmp.get(key)[kind] += parseFloat(c.amount ?? '0') || 0;
  }

  const r2 = (n) => Math.round(n * 100) / 100;
  // Only staff who actually contribute or are paid a basic in this run.
  const rows = [...byEmp.values()]
    .filter(r => r.basic || r.employee || r.employer)
    .map(r => ({ ...r, basic: r2(r.basic), employee: r2(r.employee), employer: r2(r.employer),
                 total: r2(r.employee + r.employer) }))
    .sort((a, b) => String(a.staff_id).localeCompare(String(b.staff_id), undefined, { numeric: true }));

  const totals = rows.reduce((t, r) => ({
    basic: t.basic + r.basic, employee: t.employee + r.employee, employer: t.employer + r.employer, total: t.total + r.total,
  }), { basic: 0, employee: 0, employer: 0, total: 0 });

  respond.ok(res, 'NASSIT report', {
    run: { id: String(run.id), name: run.name, date_start: run.date_start, date_end: run.date_end },
    rows,
    totals: { basic: r2(totals.basic), employee: r2(totals.employee), employer: r2(totals.employer), total: r2(totals.total) },
    // Which columns were read, so the report can show its source rather than look like magic.
    columns: { basic: [...used.basic], employee: [...used.employee], employer: [...used.employer] },
    missingNassitNumber: rows.filter(r => !r.nassit_num).length,
  });
});

// PAYE return columns, in the order of the legacy PAYE Report (the NRA monthly return layout). Each key
// maps to the payroll columns summed into it. Names follow the legacy vw_final_salaries sources across
// the staff groups (Perm / Contract / MGT / SNR MGT / UTB); back-log (BL) and 13th-month columns are
// deliberately excluded, as they were in legacy. Keys with no pattern always report 0, as in legacy.
const PAYE_COLUMNS = [
  { key: 'basic',     label: 'BASIC SALARY',            re: /^(basic salary|basic utb|casual labour( utb)?)$/i },
  { key: 'rent',      label: 'RENT ALLOWANCE',          re: /^(rent allowance( 25)?|monthly rent utb)$/i },
  { key: 'overtime',  label: 'OVERTIME',                re: /^overtime allowance( - (mgt|snr mgt))?$/i },
  { key: 'commission', label: 'COMMISSION' },
  { key: 'notice',    label: 'PAYMENT IN LIEU OF NOTICE' },
  { key: 'other',     label: 'OTHER ALLOWANCES',
    re: /^(duty|duty allowance- ?(mgt|snr mgt)|lunch allowance( - (mgt|snr mgt))?|lunch utb|stewards allowance( - (mgt|snr mgt))?|displacement|displacement allowance - (mgt|snr mgt)|audit allowance( - (mgt|snr mgt))?|word proc allowance|car allowance( - (mgt|snr mgt)| utb)?|allowances - contract|special allowance( - mgt)?|acting allowance utb|domestic utb)$/i },
  { key: 'passage',   label: 'LEAVE PASSAGE ALLOWANCE' },
  { key: 'bonus',     label: 'BONUS',                   re: /^bonus$/i },
  { key: 'leaveExcess', label: 'LEAVE ALLOWANCE IN EXCESS OF BASIC SALARY' },
  { key: 'bik',       label: 'BENEFIT IN KIND' },
  { key: 'transport', label: 'TRANSPORT',               re: /^transport allowance( - (mgt|snr mgt)| utb)?$/i },
  { key: 'clothing',  label: 'CLOTHING ALLOWANCE',      re: /^cloth allowance$/i },
  { key: 'stipend',   label: 'STIPEND' },
  { key: 'otherIncome', label: 'OTHER INCOME' },
  { key: 'nassit',    label: 'NASSIT CONTRIBUTION',     re: /^nassit\s*\(5%\)/i },
  { key: 'gross',     label: 'GROSS INCOME',            re: /^gross salary( - (contract|mgt|snr mgt)| utb)?$/i },
  { key: 'taxable',   label: 'TAXABLE INCOME',          re: /^taxable income( - (mgt|perm|snr mgt)| utb)$/i },
  { key: 'paye',      label: 'PAYE',                    re: /^(paye( - (mgt|perm|snr mgt)| utb)|witholding tax( - permanent utb)?)$/i },
];
// Contract staff have no Taxable Income column; legacy used their Gross After NASSIT instead. Only a
// fallback: added when the employee has no Taxable Income column, never on top of one.
const PAYE_TAXABLE_FALLBACK = /^gross after nassit - contract$/i;

// GET /payroll/runs/:id/paye-report — per-employee PAYE return for a generated run. The TIN column is
// the employee's NASSIT number: no separate TIN is held on the employee record.
const getPayeReport = asyncHandler(async (req, res) => {
  const id = BigInt(req.params.id);
  const [run] = await query`SELECT id, name, status, date_start, date_end FROM payrollruns WHERE id = ${id} LIMIT 1`;
  if (!run) return respond.notFound(res, 'Payroll run not found');
  if (run.status === 'Draft') return respond.badReq(res, 'Generate the payroll before running the PAYE report');

  // Lowercase aliases throughout — Postgres folds unquoted mixed-case names (see getNassitReport).
  const cells = await query`
    SELECT pd.employee, pd.amount, pc.name AS col,
           e.employee_id AS staff_code, e.firstName AS first_name, e.middleName AS middle_name,
           e.lastName AS last_name, ${EMPLOYEE_NASSIT_SQL} AS nassit_num, e.hireDate AS hire_date, e.dateOfBirth AS birth_date,
           g.label AS gender, jt.label AS job_title
    FROM   payrolldata pd
    JOIN   payrollcolumns pc ON pc.id = pd.payroll_item
    JOIN   employee e        ON e.id  = pd.employee
    LEFT JOIN CodeListValue g  ON g.id  = e.genderId
    LEFT JOIN CodeListValue jt ON jt.id = e.jobTitleId
    WHERE  pd.payroll = ${id}`;

  const mapped = PAYE_COLUMNS.filter(c => c.re);
  const used = Object.fromEntries(mapped.map(c => [c.key, new Set()]));
  const clean = v => String(v ?? '').replace(/\s+/g, ' ').trim();
  const day = v => (v ? new Date(v).toISOString().slice(0, 10) : '');
  const byEmp = new Map();
  const fallbackUsed = new Set();
  for (const c of cells) {
    const fallback = PAYE_TAXABLE_FALLBACK.test(clean(c.col));
    const kind = fallback ? null : mapped.find(m => m.re.test(clean(c.col)));
    if (!kind && !fallback) continue;
    const key = String(c.employee);
    if (!byEmp.has(key)) {
      byEmp.set(key, {
        tin: clean(c.nassit_num), staff_id: c.staff_code ?? '',
        name: [c.first_name, c.middle_name, c.last_name].map(clean).filter(Boolean).join(' '),
        date_of_entry: day(c.hire_date), date_of_birth: day(c.birth_date),
        gender: c.gender ?? '', designation: c.job_title ?? '',
        amounts: Object.fromEntries(PAYE_COLUMNS.map(p => [p.key, 0])),
        hasTaxable: false, taxableFallback: 0, fallbackCols: new Set(),
      });
    }
    const emp = byEmp.get(key);
    const amt = parseFloat(c.amount ?? '0') || 0;
    if (fallback) { emp.taxableFallback += amt; emp.fallbackCols.add(c.col); continue; }
    used[kind.key].add(c.col);
    if (kind.key === 'taxable') emp.hasTaxable = true;
    emp.amounts[kind.key] += amt;
  }
  for (const emp of byEmp.values()) {
    if (!emp.hasTaxable && emp.taxableFallback) {
      emp.amounts.taxable += emp.taxableFallback;
      emp.fallbackCols.forEach(col => fallbackUsed.add(col));
    }
  }
  fallbackUsed.forEach(col => used.taxable.add(col));

  const r2 = (n) => Math.round(n * 100) / 100;
  const rows = [...byEmp.values()]
    .map(({ hasTaxable, taxableFallback, fallbackCols, ...r }) => r)
    .filter(r => r.amounts.gross || r.amounts.paye || r.amounts.basic)
    .map(r => ({ ...r, amounts: Object.fromEntries(Object.entries(r.amounts).map(([k, v]) => [k, r2(v)])) }))
    .sort((a, b) => String(a.staff_id).localeCompare(String(b.staff_id), undefined, { numeric: true }));

  const totals = Object.fromEntries(PAYE_COLUMNS.map(p => [p.key, r2(rows.reduce((s, r) => s + r.amounts[p.key], 0))]));

  respond.ok(res, 'PAYE report', {
    run: { id: String(run.id), name: run.name, status: run.status, date_start: run.date_start, date_end: run.date_end },
    columns: PAYE_COLUMNS.map(p => ({ key: p.key, label: p.label, sources: p.re ? [...used[p.key]] : [] })),
    rows,
    totals,
    missingTin: rows.filter(r => !r.tin).length,
  });
});

// GET /payroll/runs/:id/gl-summary — the run's journal summarised by side, GL account, column and branch.
// Read-only: built by the same buildGLJournal that finalize posts, so the figures match the posting.
// Net pay credits go to each employee's own bank account (or the run's net pay account), shown as one line.
const getGlSummary = asyncHandler(async (req, res) => {
  const id = BigInt(req.params.id);
  const [run] = await query`SELECT id, name, status FROM payrollruns WHERE id = ${id} LIMIT 1`;
  if (!run) return respond.notFound(res, 'Payroll run not found');
  if (run.status === 'Draft') return respond.badReq(res, 'Generate the payroll before running the GL summary');

  const j = await buildGLJournal(id);
  const r2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
  const groups = new Map();
  const add = (side, account, column, branch, amount) => {
    const k = [side, account, column, branch].join('|');
    if (!groups.has(k)) groups.set(k, { side, account, column, branch, lines: 0, amount: 0 });
    const g = groups.get(k);
    g.lines += 1;
    g.amount += amount;
  };
  for (const d of j.debitAccounts) add('Debit', d.debitAccount, d.payrollColumn, d.debitBranch, d.debitAmount);
  for (const c of j.creditAccounts) {
    const net = c.payrollColumn === 'Net Pay';
    // Net pay lands on per-employee bank accounts (or the net-payable GL fallback): one summary line.
    add('Credit', net && !j.netCreditAccount ? (c.creditAccount === j.fallbackNetGL ? c.creditAccount : 'Employee bank accounts') : c.creditAccount,
      c.payrollColumn, net ? '' : c.creditBranch, c.creditAmount);
  }

  const lines = [...groups.values()]
    .map(g => ({ ...g, amount: r2(g.amount) }))
    .sort((a, b) => (a.side === b.side
      ? String(a.account).localeCompare(String(b.account)) || String(a.column).localeCompare(String(b.column))
      : a.side === 'Debit' ? -1 : 1));

  respond.ok(res, 'GL summary', {
    run: { id: String(run.id), name: run.name, status: run.status },
    currency: j.systemCurrency,
    lines,
    totals: { debit: j.totalDr, credit: j.totalCr, difference: j.diff },
    balanced: Math.abs(j.diff) <= 0.01,
    missingNetAccount: j.missingNetAccount,
    unmapped: j.unmapped,
  });
});

// GET /payroll/my-nassit?from=YYYY-MM-DD&to=YYYY-MM-DD — the signed-in employee's own NASSIT contributions
// per completed run, using the same columns as the admin NASSIT report.
const getMyNassit = asyncHandler(async (req, res) => {
  let empId = req.user?.employeeId ? String(req.user.employeeId) : null;
  if (!empId) {
    const [self] = await query`SELECT id FROM employee WHERE email = ${req.user?.email || ''} OR work_email = ${req.user?.email || ''} OR employee_id = ${req.user?.username || ''} LIMIT 1`;
    empId = self ? String(self.id) : null;
  }
  if (!empId) return respond.notFound(res, 'Employee record not found for this user');

  const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v ?? ''));
  const from = isDate(req.query.from) ? new Date(req.query.from) : new Date('1900-01-01');
  const to   = isDate(req.query.to)   ? new Date(req.query.to)   : new Date('2999-12-31');

  const [emp] = await query`SELECT e.employee_id AS staff_code, ${EMPLOYEE_NASSIT_SQL} AS nassit_num FROM employee e WHERE e.id = ${BigInt(empId)} LIMIT 1`;
  const cells = await query`
    SELECT pr.id AS run_id, pr.name AS run_name, pr.date_start, pr.date_end, pd.amount, pc.name AS col
    FROM   payrolldata pd
    JOIN   payrollruns pr    ON pr.id = pd.payroll
    JOIN   payrollcolumns pc ON pc.id = pd.payroll_item
    WHERE  pd.employee = ${BigInt(empId)} AND pr.status IN ('Completed','Approved')
      AND  pr.date_start BETWEEN ${from} AND ${to}
    ORDER  BY pr.date_start ASC, pr.id ASC`;

  const kindOf = (name) => Object.keys(NASSIT_COLUMNS).find(k => NASSIT_COLUMNS[k].test(String(name ?? '').trim()));
  const byRun = new Map();
  for (const c of cells) {
    const kind = kindOf(c.col);
    if (!kind) continue;
    const k = String(c.run_id);
    if (!byRun.has(k)) {
      byRun.set(k, {
        run: c.run_name,
        period: c.date_start ? `${new Date(c.date_start).toISOString().slice(0, 10)} → ${c.date_end ? new Date(c.date_end).toISOString().slice(0, 10) : ''}` : '',
        basic: 0, employee: 0, employer: 0,
      });
    }
    byRun.get(k)[kind] += parseFloat(c.amount ?? '0') || 0;
  }

  const r2 = (n) => Math.round(n * 100) / 100;
  const rows = [...byRun.values()]
    .filter(r => r.basic || r.employee || r.employer)
    .map(r => ({ ...r, basic: r2(r.basic), employee: r2(r.employee), employer: r2(r.employer), total: r2(r.employee + r.employer) }));
  const totals = rows.reduce((t, r) => ({
    basic: r2(t.basic + r.basic), employee: r2(t.employee + r.employee), employer: r2(t.employer + r.employer), total: r2(t.total + r.total),
  }), { basic: 0, employee: 0, employer: 0, total: 0 });

  respond.ok(res, 'My NASSIT contributions', {
    staff_id: emp?.staff_code ?? '', nassit_num: (emp?.nassit_num ?? '').trim(), rows, totals,
  });
});

module.exports = {
  getNassitReport, getPayslipEmailStatus, retryPayslipEmails, getPayeReport, getGlSummary, getMyNassit,
  getPayrollRuns, createPayrollRun, updatePayrollRun, deletePayrollRun, getRunColumnSuggestion,
  generatePayroll, getPayrollData, updatePayrollDataItem, finalizePayroll, retryGLPosting,
  getPayrollByReference, rejectPayrollFromBank, confirmPayrollFromBank, confirmPayrollManually,
  submitPayroll, approvePayroll, rejectPayroll, getPayrollAudit, duplicatePayrollRun,
  debugPayrollRun, buildGLJournal,
  getApprovalFlow, saveApprovalFlow, getRunStages,
  buildSalaryByEmp,
};
