ALTER TABLE "payroll_runs"
  ADD COLUMN "settingsSnapshot" JSONB,
  ADD COLUMN "cutoffDate" DATE,
  ADD COLUMN "scheduledPaymentDate" DATE;
