# Legacy data migration (`hrmdata_rcb` → HR-MANAGER)

Migrates the old IceHRM production database into the HR-MANAGER schema. Driven from
**Settings → System → Migration** (`manage_settings` permission).

| File | Role |
|---|---|
| `migrationPlan.js` | Pure declaration: what moves, in what order, what is excluded. No I/O. |
| `migrationAnalyzer.js` | Read-only dry run. Reports what *would* happen. |
| `migrationLoader.js` | The step that **writes**. |

The dry run and the loader read the same plan, so they cannot describe different migrations.

## Go-live checklist

A fresh production database is **not** ready for the migration straight after `prisma db push`.
Each of these was discovered by rehearsing against a copy, and each would have failed the real run.

1. **Seed the application's own configuration first.**
   `prisma db push` creates the *tables* but none of the seeded data. With no rows in `codelist` /
   `codelistvalue`, every lookup silently maps to null — no error, just empty columns.
   The migration maps legacy lookups onto these by label; it does not create the lists.

2. **Apply the manual migrations in `../prisma/manual-migrations/`.**
   `db push` does not recreate indexes added by hand. The loader needs
   `payrollemployees_employee_frequency_key` (unique on `employee, pay_frequency`) for its upsert,
   and `employee.nassit_num` must exist or NASSIT numbers are dropped.

3. **Then run the migration** — dry run first, read the exception list, then execute.

## Things the source data will do to you

- **`employee.email` is NOT NULL and UNIQUE**, but 509 legacy employees have no address and 233
  share one switchboard address. The loader synthesises `<staffcode>@imported.local`, following
  the convention an earlier import already established. `work_email` and `personal_email` are
  unique too, so duplicates there are nulled — first holder keeps the address.
- **NOT NULL columns with defaults** (`firstname`, `lastname`, `approvalstatus`,
  `lifecyclestatus`) still reject an explicit NULL. A default only applies when the column is
  omitted, so each needs its own fallback.
- **Postgres folded the Prisma camelCase column names to lower case.** `"firstName"` does not
  exist; `firstname` does.
- **414 duplicate `(employee, pay_frequency)` pairs** exist in the source, which predates the
  unique index. A batched upsert cannot touch the same row twice, so they are collapsed —
  latest wins.
- **`employeesalary.pay_frequency` is an enum** (`Hourly`…`Monthly`), not a number.
- **Amounts are stored as `varchar` with up to 6 decimal places.** MySQL's `SUM()` coerces them to
  float and loses precision; a naive reconciliation shows a ~0.19 difference on 196bn that is not
  really there. Compare with `SUM(CAST(amount AS DECIMAL(30,6)))`.
- **`staffmedical_hist.id` has no default** — the id must be supplied.
- **Gender is four spellings for two genders** (`M`/`Male`, `F`/`Female`); religion and gender are
  free text in the source but codelist **ids** in the target.
- **`posted_by` / `approved_by` mean different things in the two systems.** In the legacy medical
  tables they hold **employee** ids (1,833 of 1,833 join to `employees`; only 7 coincidentally
  match a user id), but this application reads them as **user** ids and shows the linked
  employee's name. Copying the numbers across would label every record with the wrong person, so
  the loader translates legacy employee id → staff code → migrated employee → that employee's user
  account, creating a **disabled** (`status = '0'`) account where none exists purely so the name
  displays. Only four people appear across the whole medical history.
- **Legacy ids that point at nothing:** `nationality = 241` (750 employees) is mapped to
  Sierra Leonean by a recorded fix in the plan; `title = 52/53/54` points at an empty `titles`
  table and is left null rather than guessed.

## Re-running: `ON CONFLICT` is not enough

Four tables have **no unique constraint** to conflict against, so `ON CONFLICT DO NOTHING` matches
nothing and a re-run appends the whole table again:

| table | constraint | first rehearsal re-run |
|---|---|---|
| `payrolldata` | primary key on `id` only | 628,478 → **882,478** |
| `employeesalary` | primary key on `id` only | 10,422 → **20,844** |
| `staffmedical` | primary key on `id` only | doubled |
| `staffmedical_hist` | **no constraints at all** | 2,166 → **4,332** |

`staffmedical_hist` is the trap: it has no primary key, so supplying the legacy id explicitly does
*not* make the conflict clause work. Only `payrollemployees` has a real natural key
(`employee, pay_frequency`) and genuinely upserts.

The loader therefore **deletes the rows it owns before reloading them** — scoped to the migrated
runs and migrated employees, so rows entered in the target by other means are untouched.

Verify idempotency by running the migration **twice** and comparing counts; do not assume it.

## Weekly top-ups

Between the first load and go-live, **Top up now** (Settings → System → Migration, or
`POST /migration/execute` with `mode: "topup"`) brings the target back in line with the old system.
The target is treated as a **mirror**: the old system wins, so edits made to migrated records in the
new system are overwritten. Do not use the target for real work until the last top-up.

| | full load | top-up |
|---|---|---|
| Employees | refreshes a fixed subset of columns | writes only new/changed rows, every migrated column including bank account |
| Payroll runs | adds new ones, never touches existing | also updates status, GL reference, finalised and approval details |
| Payroll history | deletes and reloads every run | reloads only runs that differ per employee in row count or total |
| Dependents | adds new ones | also updates relationship, gender, place of birth and ID number |
| Logins, roles, permissions | copied from the reference database | skipped once the target has users, so an administrator's changes stand |

Nothing is deleted because it vanished from the old system. Employees, runs and dependents found only
in the new system are listed in the report for a person to decide.

Each top-up's report is saved in `migration_topups` on the target, including failed runs. A failed
top-up is safe to repeat: a half-loaded payroll run no longer matches, so the next one reloads it.

Go-live: stop changes in the old system, run one last top-up, confirm the report shows the payroll
totals matching, then switch over.

## Creating the rehearsal database

```bash
npm run rehearsal:create     # create it if missing, then set up the schema
npm run rehearsal:reset      # DESTROY it and rebuild from scratch
node scripts/create-rehearsal-db.js --dry-run   # report what it would do
```

Creates the database named in `MIGRATION_REHEARSAL_URL`, pushes the Postgres schema into it and
applies the `*.postgres.sql` manual migrations — 254 tables, ready for a migration run. Takes about
three and a half minutes, nearly all of it the schema push against the remote server.

`--drop` refuses to run when the resolved URL is not `MIGRATION_REHEARSAL_URL`, or when that URL
equals `PG_URL`. Dropping is irreversible and the two URLs differ only by database name, so a typo
in `.env` must not be able to destroy production.

One manual migration reports `n/a` on a fresh database: `codelist_cuid_to_int` converts existing
cuid keys to int, and the schema already creates them as int, so there is nothing to convert.

## Three databases, three settings — keep them distinct

```
PG_URL                   the app runs and AUTHENTICATES here      → xhrm
MIGRATION_REHEARSAL_URL  the rehearsal target it WRITES to        → xhrm_migration_test
MIGRATION_REFERENCE_URL  where app CONFIG is copied from          → xhrm
```

Pointing `PG_URL` at the migration target breaks two things at once, both silently:

- **You cannot start a migration.** The app authenticates against `PG_URL`; if that is the
  database being emptied, there is no account to log in with — but the migration is what creates
  one. `POST /migration/execute` returns `401 User no longer exists`.
- **Configuration seeding stops.** A database cannot be its own reference, so roles, permissions
  and component types are skipped without an error.

It is tempting to repoint `PG_URL` at the rehearsal database to look at the migrated data. That
works for browsing, but put it back before running another migration.

Which file wins: `server.js` loads `.env.${NODE_ENV || 'development'}` FIRST, then `src/app.js`
loads `.env`. dotenv never overwrites a variable that is already set, so for any key present in
both, **`.env.development` (or `.env.production` when NODE_ENV=production) wins over `.env`**.
Keep `PG_URL` and the `MIGRATION_*` keys in one file only. The Migration screen shows the host and
database each target actually resolved to — check it after every restart.

**Every FULL run into LIVE is a clean fresh run** (`clearTarget.js`). After the schema step, every
table in `public` that is not on the `KEEP` list is backed up into a new schema
`mig_backup_<YYYYMMDDHHMMSS>` and then truncated, in one transaction. Kept: logins, roles and
permissions, app settings, lookups/code lists, leave/medical/performance/training setup, company
documents, the app's own audit trail. Each login's employee link is saved by staff code (also in
`<backup>._user_links`) and re-attached after the load. Top-ups and rehearsal runs never clear.
The confirmation shows exactly what will be cleared (`GET /migration/clear-preview`). Backup
schemas accumulate — drop old ones by hand (`DROP SCHEMA mig_backup_… CASCADE`).

Before every run (full or top-up, live or rehearsal) the target's schema is brought up to date by
`ensureSchema.js`: every `*.postgres.sql` manual migration is re-applied in filename order (they are
all idempotent), creating any missing tables. `codelist_cuid_to_int` is excluded as a one-off
conversion. If a file fails, the run stops before any data is loaded. `prisma db push` is NOT used
here — it can drop columns, which is unacceptable against live.

## The load runs in the API process

`POST /migration/execute` returns `202` immediately and the loader continues in the background of
the Node process; the UI polls `GET /migration/job`. That means:

- **Restarting or redeploying the server mid-migration kills the load.** Nothing is corrupted —
  the loader is idempotent and completed steps stay loaded — but it stops where it was and must
  be run again. Do not deploy during a migration.
- Progress lives in memory, so a server restart also loses the progress report (not the data).
- A load takes about ten minutes; if the process is behind a supervisor that restarts on idle or
  memory pressure, check that first if a run stops early.

For a go-live migration, run it when nothing else will restart the server.

## Performance: batch everything

The target is across a network link with **~550ms round-trip latency**, so the cost of a load is
the *number of statements*, not the number of rows.

| | per-row | batched |
|---|---|---|
| notches (415) | 360s | 14s |
| employees (1,280) | 11 min | 8s |
| payrolldata (628k) | ~96 h (projected) | ~9 min |

`insertMany()` exists for this. **Never add a per-row INSERT to this loader.**

## Verification

Row counts alone are not enough — reconcile the money:

```
total payroll   196,699,913,596.989   source and target, to the cent
```

Also check: no orphaned payroll rows, no duplicate staff codes, supervisor links resolved,
gender/religion resolved to ids, NASSIT numbers carried.

## Identity

**Employees are identified by `employee_id` alone.** All 1,280 are unique, so nothing is collapsed
and every employee imports.

Do not reintroduce name-based duplicate detection. An earlier rule paired on first+last name and
dropped the side with no payroll/medical history; measurement showed no UTB-coded employee has
*any* payrolldata or medical row (they are configured on the payroll roster but were never paid
through this system), so the history test had zero discriminating power and the name match was
making the whole decision. Names collide heavily — MOHAMED KAMARA is 21 different people — and the
rule would have dropped 85 records, 76 of them ACTIVE.

Shared names and shared NASSIT numbers are **reported for human review** and drive no behaviour.
