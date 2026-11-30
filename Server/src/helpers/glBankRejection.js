/**
 * Core banking rejection / confirmation callbacks for NON-payroll GL postings.
 *
 * The bank calls one pair of endpoints (POST /payroll/runs/rejection and /confirmation) for every
 * posting it holds, whatever produced it, identified only by the reference we sent. Payroll runs are
 * handled in payrollRunController; this resolves every other module that posts through postToGL:
 *
 *   leave allowance    employeeleaves.documentref        posted = allowance_status 'Paid'
 *   out of station     outofstation_requests.document_ref posted = status 'Paid'
 *   end of service     eos_settlements.document_ref       posted = status 'Paid'
 *   staff medical      staffmedical.document_ref          posted = status 'Approved' + a reference
 *   dependent medical  dependentmedical.document_ref      posted = status 'Approved' + a reference
 *   hospital claim     hospitalclaims.document_ref        posted = status 'Approved' + a reference
 *
 * A rejection puts the record back into the state its module already uses for a refused posting —
 * 'GL Failed' (leave: 'Failed GL Posting'; staff/dependent medical: the derived GL Failed of an
 * Approved row with no reference and an `error` in payment_log). That is the state the module's own
 * Retry button acts on, so once HR fixes the cause the existing flow re-posts it. Unlike a payroll run,
 * which is closed for good and replaced by a new run, these records are single postings the user
 * already knows how to retry.
 *
 * The reference is cleared because every retry refuses to post while one is set ("posting again would
 * pay it twice"). It is not lost: payment_log keeps it as `rejectedReference` together with the
 * bank's reason and the original posting response, and the rejection is written to the module's
 * history, activity log and notifications.
 *
 * Raw SQL follows the project rules: lower snake_case aliases, and the employee loaded separately
 * because the medical tables hold the employee id as VARCHAR.
 */
const { prisma }                    = require('./dbQueryHelper');
const { toBigInt }                  = require('./controllerHelpers');
const { notifyUsersWithPermission } = require('./notificationHelper');

const parse = (txt) => { try { return txt ? JSON.parse(txt) : null; } catch { return txt; } };
const logMiss = (e) => { console.error('[gl bank rejection] query failed:', e.message); return []; };

async function employeeName(id) {
  const big = toBigInt(id);
  if (big == null) return '';
  const e = await prisma.employee
    .findUnique({ where: { id: big }, select: { firstName: true, lastName: true, employee_id: true } })
    .catch(() => null);
  return e ? [e.firstName, e.lastName].filter(Boolean).join(' ') : '';
}

// `previousLog` is the original posting response; kept so the rejection never erases the evidence of
// what the bank accepted the first time.
function rejectionLog({ reference, reason, employeeNote, previousLog }) {
  return JSON.stringify({
    error: `Rejected by core banking${employeeNote ? ` for ${employeeNote}` : ''}: ${reason}`,
    rejectedReference: reference,
    bankRejection: { reference, reason, employee: employeeNote || null, rejectedAt: new Date().toISOString() },
    previous: parse(previousLog),
  });
}

// Matches a payment_log written by rejectionLog for this reference — how a repeated callback is
// recognised once the reference column has been cleared. JSON.stringify emits no spaces, so the
// fragment is exact; the hit is re-checked after parsing because LIKE treats `_` as a wildcard.
const rejectedLike = (reference) => `%"rejectedReference":${JSON.stringify(reference)}%`;
const isRejectionOf = (log, reference) => parse(log)?.rejectedReference === reference;

/**
 * Each target: how to find a record by its live reference (`find`), by an already-applied rejection
 * (`findRejected`), whether it is in its posted state, and how to move it to its failed state. `reject`
 * is conditional on the reference still being set, so two concurrent deliveries apply it once.
 */
const TARGETS = [
  {
    module: 'leave', label: 'Leave Allowance', activity: 'Leave', permission: 'manage_leave_approvals',
    notify: { action: 'LeaveSetup', type: 'leave' },
    async find(ref) {
      const [r] = await prisma.$queryRaw`
        SELECT id AS rec_id, employee AS emp, leave_name AS leave_name, allowance_status AS status,
               api_response AS log
          FROM employeeleaves WHERE documentref = ${ref} LIMIT 1`.catch(logMiss);
      return r || null;
    },
    async findRejected(ref) {
      const rows = await prisma.$queryRaw`
        SELECT id AS rec_id, employee AS emp, leave_name AS leave_name, allowance_status AS status,
               api_response AS log
          FROM employeeleaves
         WHERE allowance_status = 'Failed GL Posting' AND api_response LIKE ${rejectedLike(ref)}`.catch(logMiss);
      return rows.find(r => isRejectionOf(r.log, ref)) || null;
    },
    isPosted: (r) => r.status === 'Paid',
    failedStatus: 'Failed GL Posting',
    async name(r) { return ['Leave Allowance', await employeeName(r.emp), r.leave_name].filter(Boolean).join(' - '); },
    async reject(r, ref, log) {
      return prisma.$executeRaw`
        UPDATE employeeleaves SET allowance_status = 'Failed GL Posting', documentref = NULL, api_response = ${log}
         WHERE id = ${toBigInt(r.rec_id)} AND documentref = ${ref}`;
    },
    history: (id, msg, from, to) => require('../controllers/leaveController').writeLog(id, null, msg, from, to),
  },
  {
    module: 'out_of_station', label: 'Out of Station', activity: 'Out of Station', permission: 'approve_out_of_station',
    notify: { action: 'ManageOutOfStation', type: 'out_of_station' },
    async find(ref) {
      const [r] = await prisma.$queryRaw`
        SELECT id AS rec_id, employee AS emp, request_number AS rec_no, location AS location, status AS status,
               payment_log AS log
          FROM outofstation_requests WHERE document_ref = ${ref} LIMIT 1`.catch(logMiss);
      return r || null;
    },
    async findRejected(ref) {
      const rows = await prisma.$queryRaw`
        SELECT id AS rec_id, employee AS emp, request_number AS rec_no, location AS location, status AS status,
               payment_log AS log
          FROM outofstation_requests
         WHERE status = 'GL Failed' AND payment_log LIKE ${rejectedLike(ref)}`.catch(logMiss);
      return rows.find(r => isRejectionOf(r.log, ref)) || null;
    },
    isPosted: (r) => r.status === 'Paid',
    failedStatus: 'GL Failed',
    async name(r) { return ['Out of Station', r.rec_no, await employeeName(r.emp)].filter(Boolean).join(' - '); },
    async reject(r, ref, log) {
      return prisma.$executeRaw`
        UPDATE outofstation_requests
           SET status = 'GL Failed', document_ref = NULL, posted_at = NULL, payment_log = ${log}, updated_at = NOW()
         WHERE id = ${toBigInt(r.rec_id)} AND document_ref = ${ref}`;
    },
    history: (id, msg, from, to) => require('../controllers/outOfStationController').writeLog(id, null, msg, from, to),
  },
  {
    module: 'end_of_service', label: 'End of Service', activity: 'End of Service', permission: 'approve_end_of_service',
    notify: { action: 'ManageEndOfService', type: 'end_of_service' },
    async find(ref) {
      const [r] = await prisma.$queryRaw`
        SELECT id AS rec_id, employee AS emp, settlement_number AS rec_no, status AS status, payment_log AS log
          FROM eos_settlements WHERE document_ref = ${ref} LIMIT 1`.catch(logMiss);
      return r || null;
    },
    async findRejected(ref) {
      const rows = await prisma.$queryRaw`
        SELECT id AS rec_id, employee AS emp, settlement_number AS rec_no, status AS status, payment_log AS log
          FROM eos_settlements
         WHERE status = 'GL Failed' AND payment_log LIKE ${rejectedLike(ref)}`.catch(logMiss);
      return rows.find(r => isRejectionOf(r.log, ref)) || null;
    },
    isPosted: (r) => r.status === 'Paid',
    failedStatus: 'GL Failed',
    async name(r) { return ['End of Service', r.rec_no, await employeeName(r.emp)].filter(Boolean).join(' - '); },
    async reject(r, ref, log) {
      return prisma.$executeRaw`
        UPDATE eos_settlements
           SET status = 'GL Failed', document_ref = NULL, posted_at = NULL, payment_log = ${log}, updated_at = NOW()
         WHERE id = ${toBigInt(r.rec_id)} AND document_ref = ${ref}`;
    },
    history: (id, msg, from, to) => require('../controllers/endOfServiceController').writeLog(id, null, msg, from, to),
  },
  ...['staffmedical', 'dependentmedical'].map((table) => {
    const dependent = table === 'dependentmedical';
    // Approval and posting are separate on medical rows: the status stays 'Approved' and the API derives
    // 'GL Failed' from a missing reference plus an `error` in payment_log (hasMedicalGlFailure) — the
    // status enum has no GL Failed value. So only the reference and the log change.
    const select = dependent
      ? (where) => prisma.$queryRaw`
          SELECT id AS rec_id, employee AS emp, type_of_illness AS illness, dependant_name AS dep_name,
                 status AS status, payment_log AS log FROM dependentmedical WHERE ${where}`
      : (where) => prisma.$queryRaw`
          SELECT id AS rec_id, employee AS emp, type_of_illness AS illness, NULL AS dep_name,
                 status AS status, payment_log AS log FROM staffmedical WHERE ${where}`;
    const { Prisma } = require('@prisma/client');
    return {
      module: dependent ? 'dependent_medical' : 'staff_medical',
      label: dependent ? 'Dependent Medical' : 'Staff Medical',
      activity: 'Medical', permission: 'approve_medical',
      notify: { action: 'AdminMedical', type: 'medical' },
      async find(ref) {
        const [r] = await select(Prisma.sql`document_ref = ${ref}`).catch(logMiss);
        return r || null;
      },
      async findRejected(ref) {
        const rows = await select(Prisma.sql`document_ref IS NULL AND payment_log LIKE ${rejectedLike(ref)}`).catch(logMiss);
        return rows.find(r => isRejectionOf(r.log, ref)) || null;
      },
      isPosted: (r) => String(r.status) === 'Approved',
      failedStatus: 'GL Failed',
      async name(r) {
        return [dependent ? 'Dependent Medical' : 'Staff Medical', await employeeName(r.emp), r.dep_name, r.illness]
          .filter(Boolean).join(' - ');
      },
      async reject(r, ref, log) {
        return dependent
          ? prisma.$executeRaw`UPDATE dependentmedical SET document_ref = NULL, payment_log = ${log}
                                WHERE id = ${toBigInt(r.rec_id)} AND document_ref = ${ref}`
          : prisma.$executeRaw`UPDATE staffmedical SET document_ref = NULL, payment_log = ${log}
                                WHERE id = ${toBigInt(r.rec_id)} AND document_ref = ${ref}`;
      },
      history: null,
    };
  }),
  {
    module: 'hospital_claim', label: 'Hospital Claim', activity: 'Medical', permission: 'approve_medical',
    notify: { action: 'AdminMedical', type: 'medical' },
    async find(ref) {
      const [r] = await prisma.$queryRaw`
        SELECT hc.id AS rec_id, hc.invoice_no AS rec_no, hc.status AS status, hc.payment_log AS log, rh.name AS hospital
          FROM hospitalclaims hc LEFT JOIN registeredhospitals rh ON rh.id = hc.hospital
         WHERE hc.document_ref = ${ref} LIMIT 1`.catch(logMiss);
      return r || null;
    },
    async findRejected(ref) {
      const rows = await prisma.$queryRaw`
        SELECT hc.id AS rec_id, hc.invoice_no AS rec_no, hc.status AS status, hc.payment_log AS log, rh.name AS hospital
          FROM hospitalclaims hc LEFT JOIN registeredhospitals rh ON rh.id = hc.hospital
         WHERE hc.status = 'GL Failed' AND hc.payment_log LIKE ${rejectedLike(ref)}`.catch(logMiss);
      return rows.find(r => isRejectionOf(r.log, ref)) || null;
    },
    isPosted: (r) => r.status === 'Approved',
    failedStatus: 'GL Failed',
    async name(r) { return ['Hospital Claim', r.hospital, r.rec_no].filter(Boolean).join(' - '); },
    async reject(r, ref, log) {
      return prisma.$executeRaw`
        UPDATE hospitalclaims SET status = 'GL Failed', document_ref = NULL, payment_log = ${log}
         WHERE id = ${Number(r.rec_id)} AND document_ref = ${ref}`;
    },
    history: null,
  },
];

/** The non-payroll record currently holding `reference`, as { target, row }, or null. */
async function findPosting(reference) {
  for (const target of TARGETS) {
    const row = await target.find(reference);
    if (row) return { target, row };
  }
  return null;
}

/** The non-payroll record whose posting under `reference` was already rejected, as { target, row }, or null. */
async function findRejectedPosting(reference) {
  for (const target of TARGETS) {
    const row = await target.findRejected(reference);
    if (row) return { target, row };
  }
  return null;
}

/**
 * Apply a core banking rejection to whichever non-payroll record holds `reference`.
 *
 * Returns null when no module holds it (the caller answers 404), otherwise
 *   { code: 'ok' | 'already' | 'conflict', message, data }
 * 'already' is a repeated delivery and must answer success; 'conflict' is a record that is not in its
 * posted state (so the two systems disagree) and answers 400 with the reason.
 */
async function rejectNonPayrollPosting(reference, { reason, employeeNote, req }) {
  const hit = await findPosting(reference);

  if (!hit) {
    // A repeated callback: the first one cleared the reference, so look for its record of it.
    for (const target of TARGETS) {
      const row = await target.findRejected(reference);
      if (!row) continue;
      return {
        code: 'already',
        message: `${target.label} posting was already rejected`,
        data: {
          module: target.module, moduleLabel: target.label, id: String(row.rec_id), name: await target.name(row),
          reference, status: target.failedStatus, rejection_reason: parse(row.log)?.error ?? null,
        },
      };
    }
    return null;
  }

  const { target, row } = hit;
  const name = await target.name(row);
  if (!target.isPosted(row)) {
    return {
      code: 'conflict',
      message: `${target.label} "${name}" is ${row.status}, not posted — only a posting that reached the core banking system can be rejected by it`,
    };
  }

  const log = rejectionLog({ reference, reason, employeeNote, previousLog: row.log });
  const fullReason = parse(log).error;
  const changed = await target.reject(row, reference, log);
  if (!changed) {
    // Another delivery of the same callback got there between the read and the update.
    return {
      code: 'already',
      message: `${target.label} posting was already rejected`,
      data: { module: target.module, moduleLabel: target.label, id: String(row.rec_id), name, reference, status: target.failedStatus, rejection_reason: fullReason },
    };
  }

  if (target.history) {
    await target.history(row.rec_id, `${fullReason} (GL reference ${reference})`.slice(0, 500), String(row.status), target.failedStatus)
      .catch(() => {});
  }
  const { logActivity } = require('../controllers/auditController');
  logActivity({
    module: target.activity, action: 'bank_rejection', entityId: String(row.rec_id), entityName: name,
    userName: 'Core Banking',
    ip: req?.headers?.['x-forwarded-for']?.split(',')[0]?.trim() ?? req?.socket?.remoteAddress ?? null,
    details: { reference, reason, employee: employeeNote || null },
  });
  notifyUsersWithPermission(target.permission, {
    message: `Core banking rejected the ${target.label.toLowerCase()} posting "${name}": ${reason}. Fix the cause and retry the GL posting.`,
    ...target.notify,
  }).catch(() => {});

  return {
    code: 'ok',
    message: `${target.label} posting rejected`,
    data: {
      module: target.module, moduleLabel: target.label, id: String(row.rec_id), name,
      reference, status: target.failedStatus, rejection_reason: fullReason,
    },
  };
}

module.exports = { findPosting, findRejectedPosting, rejectNonPayrollPosting };
