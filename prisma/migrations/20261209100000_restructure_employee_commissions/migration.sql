CREATE TABLE "employee_commissions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "companyId" UUID NOT NULL,
    "employeeId" UUID NOT NULL,
    "code" TEXT,
    "paymentMode" TEXT NOT NULL DEFAULT 'ONE_TIME',
    "effectiveFrom" DATE NOT NULL,
    "effectiveTo" DATE,
    "amount" DECIMAL(14,2) NOT NULL,
    "referenceId" TEXT,
    "description" TEXT,
    "notes" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "approvedBy" UUID,
    "approvedAt" TIMESTAMPTZ(3),
    "approvalComment" TEXT,
    "paidAt" TIMESTAMPTZ(3),
    "createdBy" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "employee_commissions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "employee_commissions_companyId_id_key"
    ON "employee_commissions"("companyId", "id");

CREATE UNIQUE INDEX "employee_commissions_companyId_code_key"
    ON "employee_commissions"("companyId", "code");

CREATE INDEX "employee_commissions_companyId_employeeId_status_idx"
    ON "employee_commissions"("companyId", "employeeId", "status");

CREATE INDEX "employee_commissions_companyId_effectiveFrom_effectiveTo_idx"
    ON "employee_commissions"("companyId", "effectiveFrom", "effectiveTo");

ALTER TABLE "employee_commissions"
    ADD CONSTRAINT "employee_commissions_companyId_fkey"
    FOREIGN KEY ("companyId") REFERENCES "companies"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "employee_commissions"
    ADD CONSTRAINT "employee_commissions_employeeId_fkey"
    FOREIGN KEY ("companyId", "employeeId") REFERENCES "employees"("companyId", "id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

INSERT INTO "employee_commissions" (
    "id",
    "companyId",
    "employeeId",
    "code",
    "paymentMode",
    "effectiveFrom",
    "amount",
    "referenceId",
    "description",
    "notes",
    "status",
    "approvedBy",
    "approvedAt",
    "approvalComment",
    "paidAt",
    "createdAt",
    "updatedAt"
)
SELECT
    r."id",
    r."companyId",
    r."employeeId",
    'COM-LEGACY-' || SUBSTRING(r."id"::text, 1, 8),
    'ONE_TIME',
    r."createdDate",
    r."amount",
    r."referenceId",
    r."planName",
    r."notes",
    CASE
        WHEN r."status" IN ('PENDING_APPROVAL', 'PENDING') THEN 'PENDING'
        WHEN r."status" = 'READY_FOR_PAYROLL' THEN 'APPROVED'
        ELSE r."status"
    END,
    r."approvedBy",
    r."approvedAt",
    r."approvalComment",
    CASE WHEN r."status" = 'PAID' THEN r."createdAt" ELSE NULL END,
    r."createdAt",
    r."createdAt"
FROM "commission_payroll_records" r
WHERE NOT EXISTS (
    SELECT 1 FROM "employee_commissions" e WHERE e."id" = r."id"
);
