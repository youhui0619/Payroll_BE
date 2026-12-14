-- One-time commissions record the payroll run that included them, so a run
-- that is calculated but not yet paid keeps later runs from taking them.
ALTER TABLE "employee_commissions" ADD COLUMN "payrollRunId" UUID;

CREATE INDEX "employee_commissions_companyId_payrollRunId_idx"
    ON "employee_commissions"("companyId", "payrollRunId");

ALTER TABLE "employee_commissions"
    ADD CONSTRAINT "employee_commissions_companyId_payrollRunId_fkey"
    FOREIGN KEY ("companyId", "payrollRunId") REFERENCES "payroll_runs"("companyId", "id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
