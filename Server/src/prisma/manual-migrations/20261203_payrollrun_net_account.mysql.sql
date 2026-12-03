-- Let a payroll run credit its net pay to one account. See 20261203_payrollrun_net_account.postgres.sql.
-- Re-running fails with "Duplicate column" — harmless.

ALTER TABLE payrollruns ADD COLUMN net_credit_account VARCHAR(50) NULL;
