// ─────────────────────────────────────────────────────────────────────────────
// Clear the LIVE target before a full migration, keeping logins, access control and app setup.
//
// The operator wants every full load into live to be a clean, fresh run — no leftovers from earlier
// loads or from testing — without losing the things that are configured by hand in this app: user
// accounts, roles and permissions, settings, lookups and other setup screens.
//
// So this works from a KEEP list: every table in `public` that is not on it is cleared. A keep list
// (rather than a clear list) is what makes the run genuinely fresh — a table added later is cleared
// by default, and only setup tables have to be named here.
//
// Safety:
//   • Only ever called for target 'live' + mode 'full' (see migrationController). Top-ups never clear.
//   • Every non-empty table it clears is first copied into a new schema, mig_backup_<timestamp>, in
//     the same database. Restoring a table is `INSERT INTO public.t SELECT * FROM mig_backup_….t`.
//   • Everything — backup, unlinking, truncate — runs in ONE transaction. Any failure rolls the whole
//     thing back and the migration does not start.
//   • No CASCADE. Instead, every foreign key from a kept table into a cleared table is found up front
//     and its column set to NULL (logins → employee is the important one). If such a column is NOT
//     NULL the clear refuses, rather than letting CASCADE silently empty a kept table.
//
// Logins: each user's link to an employee is remembered by STAFF CODE before clearing and re-attached
// after the load (relinkUsers), because employee ids change on a fresh load.
// ─────────────────────────────────────────────────────────────────────────────
const { Client } = require('pg');

/** Tables that survive a fresh live run. Everything else in `public` is cleared. */
const KEEP = {
  'Logins and access': [
    'users', 'roles', 'permissions', 'model_has_roles', 'model_has_permissions', 'role_has_permissions',
    'userroles', 'refresh_tokens', 'restaccesstokens',
  ],
  'App settings': [
    'settings', 'app_settings', 'module_settings', 'modules', 'message_overrides', 'payslip_settings',
    'paysliptemplates', 'customfields', 'fieldnamemappings', 'forms', 'reports', 'userreports',
    'reviewtemplates', 'crons', 'systemdata', 'migrations', 'tags', 'supportedlanguages', 'timezones',
  ],
  'Lookups (code lists)': [
    'codelist', 'codelistvalue', 'salarycomponenttype', 'currencytypes', 'country', 'nationality',
    'province', 'titles', 'maritalstatus', 'ethnicity', 'languages', 'skills', 'certifications',
    'educations', 'educationlevel', 'experiencelevel', 'industry', 'jobfunction', 'employementtype',
    'employmentstatus', 'immigrationstatus', 'paymenttype', 'assettypes', 'overtimecategories',
    'expensescategories', 'expensespaymentmethods', 'expensesbusinesspurpose',
  ],
  'Leave, medical and other setup': [
    'leavetypes', 'leaverules', 'leaveperiods', 'leavegroups', 'leavetype_groups', 'holidays', 'workdays',
    'registeredhospitals', 'eos_bands', 'outofstation_rates',
    'performance_competency', 'performance_cycle', 'performance_goal_template', 'performance_goal_template_item',
    'trainingcatalog', 'trainingcatalogslot', 'courses',
    // Company-wide documents (policies, handbooks) uploaded in this app — nothing reloads them.
    'companydocuments',
  ],
  'Audit trail and AI knowledge': [
    // The app's own audit trail records who did what in THIS system — including this clear. The
    // legacy `auditlog` (singular) is migration data and is cleared.
    'auditlogs', 'payroll_api_access_log', 'ai_knowledge', 'ai_embeddings',
  ],
};
const KEEP_SET = new Set(Object.values(KEEP).flat());

async function connect(url) {
  const c = new Client({ connectionString: url, connectionTimeoutMillis: 20000, query_timeout: 600000 });
  c.on('error', () => {});
  await c.connect();
  return c;
}

const q = (name) => `"${String(name).replace(/"/g, '""')}"`;

/** Tables, exact row counts, and keep→clear foreign keys. Read-only. */
async function inspect(client) {
  const tables = (await client.query(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`)).rows.map(r => r.table_name);

  const rows = {};
  for (const t of tables) rows[t] = (await client.query(`SELECT COUNT(*)::int n FROM public.${q(t)}`)).rows[0].n;

  // Foreign keys from a KEPT table into a CLEARED table — these would block TRUNCATE (or, with
  // CASCADE, empty the kept table), so their columns are nulled instead.
  const fks = (await client.query(`
    SELECT src.relname AS src, dst.relname AS dst, a.attname AS col, a.attnotnull AS notnull
      FROM pg_constraint c
      JOIN pg_class src ON src.oid = c.conrelid
      JOIN pg_class dst ON dst.oid = c.confrelid
      JOIN pg_namespace n ON n.oid = src.relnamespace AND n.nspname = 'public'
      JOIN LATERAL unnest(c.conkey) k(attnum) ON TRUE
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
     WHERE c.contype = 'f'`)).rows;

  const clear = tables.filter(t => !KEEP_SET.has(t));
  const clearSet = new Set(clear);
  const unlink = fks.filter(f => KEEP_SET.has(f.src) && clearSet.has(f.dst));

  return {
    tables,
    rows,
    clear: clear.map(t => ({ table: t, rows: rows[t] })),
    keep: Object.entries(KEEP).map(([group, list]) => ({
      group,
      tables: list.filter(t => rows[t] !== undefined).map(t => ({ table: t, rows: rows[t] })),
    })),
    unlink,
  };
}

/** What a clear WOULD do — for the confirmation screen. Writes nothing. */
async function previewClear(targetUrl) {
  const c = await connect(targetUrl);
  try {
    const p = await inspect(c);
    const nonEmpty = p.clear.filter(x => x.rows > 0);
    return {
      clearTables: nonEmpty.sort((a, b) => b.rows - a.rows),
      clearTableCount: p.clear.length,
      clearRowCount: nonEmpty.reduce((s, x) => s + x.rows, 0),
      keep: p.keep,
      blocked: p.unlink.filter(f => f.notnull).map(f => `${f.src}.${f.col} → ${f.dst}`),
    };
  } finally {
    await c.end().catch(() => {});
  }
}

/**
 * Back up and clear. Returns what was done plus the user→staff-code links to restore after the load.
 * @throws and rolls back on any failure — nothing is cleared then.
 */
async function clearTarget(targetUrl) {
  const c = await connect(targetUrl);
  try {
    const p = await inspect(c);

    const blocked = p.unlink.filter(f => f.notnull);
    if (blocked.length) {
      throw new Error('Cannot clear: a kept table has a required link to a table that would be cleared ('
        + blocked.map(f => `${f.src}.${f.col} → ${f.dst}`).join(', ') + '). Nothing was changed.');
    }

    const toClear = p.clear.map(x => x.table);
    const nonEmpty = p.clear.filter(x => x.rows > 0);

    // Remember which employee each login belongs to, by staff code — ids change on a fresh load.
    const userLinks = (await c.query(`
      SELECT u.id, e.employee_id AS code
        FROM users u JOIN employee e ON e.id::text = u.employeeid::text
       WHERE e.employee_id IS NOT NULL`)).rows;

    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);   // YYYYMMDDHHMMSS
    const backupSchema = `mig_backup_${stamp}`;

    await c.query('BEGIN');
    try {
      await c.query(`CREATE SCHEMA ${q(backupSchema)}`);
      for (const { table } of nonEmpty) {
        await c.query(`CREATE TABLE ${q(backupSchema)}.${q(table)} AS TABLE public.${q(table)}`);
      }
      // The login → staff-code links are otherwise held only in server memory until the load ends;
      // a restart mid-load would lose them. Kept here, they can always be restored with:
      //   UPDATE users u SET employeeid = e.id FROM <schema>._user_links l JOIN employee e
      //     ON e.employee_id = l.staff_code WHERE u.id::text = l.user_id;
      await c.query(`CREATE TABLE ${q(backupSchema)}._user_links (user_id TEXT, staff_code TEXT)`);
      for (const l of userLinks) {
        await c.query(`INSERT INTO ${q(backupSchema)}._user_links VALUES ($1, $2)`, [String(l.id), l.code]);
      }

      // Logins created by earlier migrations purely so historical names display (empty password,
      // status '0') point at employees that are about to go; the load recreates them.
      const placeholders = await c.query(`
        DELETE FROM users u
         WHERE COALESCE(u.password, '') = '' AND u.status::text = '0'
           AND NOT EXISTS (SELECT 1 FROM model_has_roles m WHERE m.model_id::text = u.id::text)`);

      // Unlink kept rows from tables being cleared (e.g. a login's employee) instead of CASCADE.
      for (const f of p.unlink) {
        await c.query(`UPDATE public.${q(f.src)} SET ${q(f.col)} = NULL WHERE ${q(f.col)} IS NOT NULL`);
      }
      // users.employeeid / users.employee have no FK constraint but still point at employee ids.
      await c.query(`UPDATE users SET employeeid = NULL, employee = NULL`);

      if (toClear.length) {
        await c.query(`TRUNCATE ${toClear.map(t => 'public.' + q(t)).join(', ')} RESTART IDENTITY`);
      }
      await c.query('COMMIT');

      return {
        backupSchema,
        clearedTables: nonEmpty.length,
        clearedRows: nonEmpty.reduce((s, x) => s + x.rows, 0),
        placeholdersRemoved: placeholders.rowCount,
        userLinks,
      };
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      throw err;
    }
  } finally {
    await c.end().catch(() => {});
  }
}

/** After the load: point each kept login back at its employee, matched by staff code. */
async function relinkUsers(targetUrl, userLinks) {
  if (!userLinks?.length) return { relinked: 0, notFound: [] };
  const c = await connect(targetUrl);
  try {
    let relinked = 0;
    const notFound = [];
    for (const { id, code } of userLinks) {
      const r = await c.query(
        `UPDATE users SET employeeid = e.id FROM employee e
          WHERE users.id::text = $1::text AND e.employee_id = $2`, [id, code]);
      if (r.rowCount) relinked++; else notFound.push(code);
    }
    return { relinked, notFound };
  } finally {
    await c.end().catch(() => {});
  }
}

module.exports = { KEEP, previewClear, clearTarget, relinkUsers };
