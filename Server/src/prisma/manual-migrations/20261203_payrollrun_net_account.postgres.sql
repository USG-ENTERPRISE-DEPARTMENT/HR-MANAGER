-- Let a payroll run credit its net pay to one account. Idempotent.
--
-- payrollruns.net_credit_account: e.g. a rice subsidy suspense account. When set, the run's net pay is
--   credited there instead of to each employee's bank account. NULL = employees' accounts, as before.

ALTER TABLE payrollruns ADD COLUMN IF NOT EXISTS net_credit_account VARCHAR(50) NULL;
