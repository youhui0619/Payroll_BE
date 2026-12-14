-- Maker-checker: record who calculated a payroll run so a different
-- HR/Finance user must approve it.
ALTER TABLE "payroll_runs"
  ADD COLUMN "calculatedBy" UUID,
  ADD COLUMN "calculatedAt" TIMESTAMPTZ(3);
