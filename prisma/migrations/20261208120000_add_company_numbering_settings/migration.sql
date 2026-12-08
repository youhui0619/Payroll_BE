ALTER TABLE "payroll_settings"
    ADD COLUMN "payslipNumberFormat" TEXT,
    ADD COLUMN "leaveNumberFormat" TEXT,
    ADD COLUMN "basicSalaryNumberFormat" TEXT,
    ADD COLUMN "overtimeNumberFormat" TEXT,
    ADD COLUMN "claimsAndAllowanceNumberFormat" TEXT,
    ADD COLUMN "bonusNumberFormat" TEXT,
    ADD COLUMN "commissionAndIncentivesNumberFormat" TEXT;

INSERT INTO "payroll_settings" ("companyId")
SELECT ps."companyId"
FROM "payslip_settings" ps
LEFT JOIN "payroll_settings" existing
  ON existing."companyId" = ps."companyId"
WHERE existing."companyId" IS NULL
ON CONFLICT ("companyId") DO NOTHING;

UPDATE "payroll_settings" payroll
SET "payslipNumberFormat" = COALESCE(
    payslip."payslipNumberFormat",
    'PAY-{YYYY}-{MM}-{EMPLOYEE_ID}'
  )
FROM "payslip_settings" payslip
WHERE payroll."companyId" = payslip."companyId";

UPDATE "payroll_settings"
SET "payslipNumberFormat" = 'PAY-{YYYY}-{MM}-{EMPLOYEE_ID}'
WHERE "payslipNumberFormat" IS NULL;

UPDATE "payroll_settings"
SET "leaveNumberFormat" = '{LEAVE_CODE}-{YYYY}-{NUMBERING}'
WHERE "leaveNumberFormat" IS NULL;

UPDATE "payroll_settings"
SET "basicSalaryNumberFormat" = 'SAL-{YYYY}-{MM}-{EMPLOYEE_ID}-{NUMBERING}'
WHERE "includeBasicSalary" = true AND "basicSalaryNumberFormat" IS NULL;

UPDATE "payroll_settings"
SET "overtimeNumberFormat" = 'OT-{YYYY}-{MM}-{EMPLOYEE_ID}-{NUMBERING}'
WHERE "includeOvertime" = true AND "overtimeNumberFormat" IS NULL;

UPDATE "payroll_settings"
SET "claimsAndAllowanceNumberFormat" = 'CLM-{YYYY}-{MM}-{EMPLOYEE_ID}-{NUMBERING}'
WHERE "includeClaimsAndAllowance" = true AND "claimsAndAllowanceNumberFormat" IS NULL;

UPDATE "payroll_settings"
SET "bonusNumberFormat" = 'BON-{YYYY}-{MM}-{EMPLOYEE_ID}-{NUMBERING}'
WHERE "includeBonus" = true AND "bonusNumberFormat" IS NULL;

UPDATE "payroll_settings"
SET "commissionAndIncentivesNumberFormat" = 'COM-{YYYY}-{MM}-{EMPLOYEE_ID}-{NUMBERING}'
WHERE "includeCommissionAndIncentives" = true
  AND "commissionAndIncentivesNumberFormat" IS NULL;

ALTER TABLE "payslip_settings"
    DROP COLUMN "payslipNumberFormat";

CREATE TABLE "company_number_counters" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "companyId" UUID NOT NULL,
    "counterType" TEXT NOT NULL,
    "scopeKey" TEXT NOT NULL DEFAULT 'GLOBAL',
    "currentValue" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "company_number_counters_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "company_number_counters_companyId_counterType_scopeKey_key"
    ON "company_number_counters"("companyId", "counterType", "scopeKey");

CREATE INDEX "company_number_counters_companyId_counterType_idx"
    ON "company_number_counters"("companyId", "counterType");

ALTER TABLE "company_number_counters"
    ADD CONSTRAINT "company_number_counters_companyId_fkey"
    FOREIGN KEY ("companyId") REFERENCES "companies"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
