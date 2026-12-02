// ─────────────────────────────────────────────────────────────────────────────
// Bring the migration target's schema up to date before anything is loaded.
//
// Applies every `*.postgres.sql` file in src/prisma/manual-migrations, in filename (date) order, so a
// target that is behind the code — e.g. live `xhrm` missing the End of Service, Out of Station and
// payslip-queue tables — gets them created first instead of failing halfway through the load.
//
// Why manual migrations and NOT `prisma db push`:
//   push with --accept-data-loss can drop columns and tables to match the schema file. That is fine
//   for the disposable rehearsal database (scripts/create-rehearsal-db.js) and never acceptable
//   against live. The manual migrations are additive and written to be re-run: CREATE … IF NOT
//   EXISTS, ON CONFLICT DO NOTHING, and DO-blocks guarded on the current column type.
//
// Each file is sent as one multi-statement query, which Postgres runs as a single implicit
// transaction (files that carry their own BEGIN/COMMIT are honoured). A failure rolls that file back.
// "already exists" / "duplicate" errors mean the object is there already and count as satisfied;
// any other failure stops the migration before a single row is loaded.
// ─────────────────────────────────────────────────────────────────────────────
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

const MANUAL_DIR = path.join(__dirname, '..', '..', 'prisma', 'manual-migrations');

/**
 * One-off data conversions that must never be re-run automatically.
 *
 * codelist_cuid_to_int: its "already converted" guard only RETURNs out of its first DO block; the
 * ALTER/UPDATE statements after it still execute. Today that fails and rolls back (the mapping
 * tables it expects were never created), but a destructive script that is only safe by accident does
 * not belong in an automatic step. Every current database is already int-keyed.
 */
const SKIP = new Set(['codelist_cuid_to_int.postgres.sql']);

function listFiles() {
  if (!fs.existsSync(MANUAL_DIR)) return [];
  return fs.readdirSync(MANUAL_DIR).filter(f => f.endsWith('.postgres.sql') && !SKIP.has(f)).sort();
}

async function publicTables(client) {
  const r = await client.query(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`);
  return new Set(r.rows.map(x => x.table_name));
}

/**
 * @param {string} targetUrl
 * @returns {Promise<{applied:string[], present:string[], createdTables:string[], tablesBefore:number, tablesAfter:number}>}
 * @throws when a file fails for any reason other than "already exists" — nothing is loaded then.
 */
async function ensureSchema(targetUrl) {
  const client = new Client({ connectionString: targetUrl, connectionTimeoutMillis: 20000, query_timeout: 600000 });
  client.on('error', () => {});
  await client.connect();
  try {
    const before = await publicTables(client);
    const applied = [], present = [];

    for (const f of listFiles()) {
      const sql = fs.readFileSync(path.join(MANUAL_DIR, f), 'utf8');
      try {
        await client.query(sql);
        applied.push(f);
      } catch (err) {
        // A file with its own BEGIN leaves the session in an aborted transaction on error.
        await client.query('ROLLBACK').catch(() => {});
        if (/already exists|duplicate/i.test(err.message)) { present.push(f); continue; }
        const e = new Error(`Schema update failed in ${f}: ${err.message.split('\n')[0]}`);
        e.file = f;
        throw e;
      }
    }

    const after = await publicTables(client);
    return {
      applied,
      present,
      createdTables: [...after].filter(t => !before.has(t)).sort(),
      tablesBefore: before.size,
      tablesAfter: after.size,
    };
  } finally {
    await client.end().catch(() => {});
  }
}

module.exports = { ensureSchema, listFiles, SKIP };
