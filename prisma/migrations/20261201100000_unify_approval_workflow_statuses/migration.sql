-- Use one submitted status plus a separate approval stage for all request workflows.
ALTER TYPE "LeaveApprovalStage" RENAME TO "ApprovalStage";

ALTER TABLE "attendance_adjustments"
  ADD COLUMN "approvalStage" "ApprovalStage",
  ADD COLUMN "pendingApproverMembershipId" UUID,
  ADD COLUMN "submittedAt" TIMESTAMPTZ(3);

ALTER TABLE "claims"
  ADD COLUMN "approvalStage" "ApprovalStage",
  ADD COLUMN "pendingApproverMembershipId" UUID;

ALTER TABLE "overtime_requests"
  ADD COLUMN "approvalStage" "ApprovalStage",
  ADD COLUMN "pendingApproverMembershipId" UUID;

UPDATE "attendance_adjustments"
SET
  "status" = 'PENDING_APPROVAL',
  "approvalStage" = CASE
    WHEN "status" = 'PENDING_MANAGER' THEN 'MANAGER'::"ApprovalStage"
    WHEN "status" = 'PENDING_HR' THEN 'HR'::"ApprovalStage"
    ELSE "approvalStage"
  END,
  "submittedAt" = COALESCE("submittedAt", "createdAt")
WHERE "status" IN ('PENDING_MANAGER', 'PENDING_HR');

UPDATE "claims"
SET "status" = 'PENDING'
WHERE "status" = 'DRAFT';

UPDATE "claim_events"
SET "status" = 'PENDING'
WHERE "status" = 'DRAFT';

UPDATE "claims"
SET
  "status" = 'PENDING_APPROVAL',
  "approvalStage" = CASE
    WHEN "status" = 'PENDING_MANAGER' THEN 'MANAGER'::"ApprovalStage"
    WHEN "status" = 'PENDING_FINANCE' THEN 'FINANCE'::"ApprovalStage"
    ELSE "approvalStage"
  END,
  "submittedAt" = COALESCE("submittedAt", "createdAt")
WHERE "status" IN ('PENDING_MANAGER', 'PENDING_FINANCE');

UPDATE "claim_events"
SET "status" = 'PENDING_APPROVAL'
WHERE "status" IN ('PENDING_MANAGER', 'PENDING_FINANCE');

UPDATE "overtime_requests"
SET "status" = 'PENDING'
WHERE "status" = 'DRAFT';

UPDATE "overtime_requests"
SET
  "status" = 'PENDING_APPROVAL',
  "approvalStage" = 'MANAGER'::"ApprovalStage",
  "submittedAt" = COALESCE("submittedAt", "createdAt")
WHERE "status" = 'PENDING_MANAGER';

UPDATE "attendance_adjustment_events"
SET "fromStatus" = 'PENDING_APPROVAL'
WHERE "fromStatus" IN ('PENDING_MANAGER', 'PENDING_HR');

UPDATE "attendance_adjustment_events"
SET "toStatus" = 'PENDING_APPROVAL'
WHERE "toStatus" IN ('PENDING_MANAGER', 'PENDING_HR');

-- All active request workflows now use the same status vocabulary.
CREATE TYPE "RequestStatus_final" AS ENUM (
  'PENDING',
  'PENDING_APPROVAL',
  'APPROVED',
  'REJECTED',
  'CANCELLED',
  'PAID'
);

ALTER TABLE "attendance_adjustments"
  ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "attendance_adjustment_events"
  ALTER COLUMN "fromStatus" TYPE "RequestStatus_final"
    USING ("fromStatus"::text::"RequestStatus_final"),
  ALTER COLUMN "toStatus" TYPE "RequestStatus_final"
    USING ("toStatus"::text::"RequestStatus_final");
ALTER TABLE "claims"
  ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "claim_events"
  ALTER COLUMN "status" TYPE "RequestStatus_final"
    USING ("status"::text::"RequestStatus_final");
ALTER TABLE "leave_requests"
  ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "leave_events"
  ALTER COLUMN "status" TYPE "RequestStatus_final"
    USING ("status"::text::"RequestStatus_final");
ALTER TABLE "overtime_requests"
  ALTER COLUMN "status" DROP DEFAULT;

ALTER TABLE "attendance_adjustments"
  ALTER COLUMN "status" TYPE "RequestStatus_final"
    USING ("status"::text::"RequestStatus_final");
ALTER TABLE "claims"
  ALTER COLUMN "status" TYPE "RequestStatus_final"
    USING ("status"::text::"RequestStatus_final");
ALTER TABLE "leave_requests"
  ALTER COLUMN "status" TYPE "RequestStatus_final"
    USING ("status"::text::"RequestStatus_final");
ALTER TABLE "overtime_requests"
  ALTER COLUMN "status" TYPE "RequestStatus_final"
    USING ("status"::text::"RequestStatus_final");

DROP TYPE "RequestStatus";
ALTER TYPE "RequestStatus_final" RENAME TO "RequestStatus";

UPDATE "claims" AS request
SET "pendingApproverMembershipId" = membership.id
FROM "company_memberships" AS membership
WHERE request."status" = 'PENDING_APPROVAL'
  AND request."approvalStage" = 'MANAGER'
  AND request."managerId" IS NOT NULL
  AND membership."companyId" = request."companyId"
  AND membership."employeeId" = request."managerId"
  AND membership.active = true;

UPDATE "overtime_requests" AS request
SET "pendingApproverMembershipId" = membership.id
FROM "company_memberships" AS membership
JOIN "employees" AS employee
  ON employee."companyId" = request."companyId"
 AND employee.id = request."employeeId"
WHERE request."status" = 'PENDING_APPROVAL'
  AND request."approvalStage" = 'MANAGER'
  AND employee."managerId" IS NOT NULL
  AND membership."companyId" = request."companyId"
  AND membership."employeeId" = employee."managerId"
  AND membership.active = true;

UPDATE "attendance_adjustments" AS request
SET "pendingApproverMembershipId" = membership.id
FROM "company_memberships" AS membership
JOIN "employees" AS employee
  ON employee."companyId" = request."companyId"
 AND employee.id = request."employeeId"
WHERE request."status" = 'PENDING_APPROVAL'
  AND request."approvalStage" = 'MANAGER'
  AND employee."managerId" IS NOT NULL
  AND membership."companyId" = request."companyId"
  AND membership."employeeId" = employee."managerId"
  AND membership.active = true;

ALTER TABLE "attendance_adjustments"
  ALTER COLUMN "status" SET DEFAULT 'PENDING_APPROVAL'::"RequestStatus";
ALTER TABLE "claims"
  ALTER COLUMN "status" SET DEFAULT 'PENDING'::"RequestStatus";
ALTER TABLE "overtime_requests"
  ALTER COLUMN "status" SET DEFAULT 'PENDING'::"RequestStatus";

ALTER TABLE "attendance_adjustments"
  ADD CONSTRAINT "attendance_adjustments_pendingApproverMembershipId_fkey"
  FOREIGN KEY ("pendingApproverMembershipId")
  REFERENCES "company_memberships"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "claims"
  ADD CONSTRAINT "claims_pendingApproverMembershipId_fkey"
  FOREIGN KEY ("pendingApproverMembershipId")
  REFERENCES "company_memberships"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "overtime_requests"
  ADD CONSTRAINT "overtime_requests_pendingApproverMembershipId_fkey"
  FOREIGN KEY ("pendingApproverMembershipId")
  REFERENCES "company_memberships"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE INDEX "attendance_adjustments_companyId_status_approvalStage_idx"
  ON "attendance_adjustments"("companyId", "status", "approvalStage");
CREATE INDEX "claims_companyId_status_approvalStage_idx"
  ON "claims"("companyId", "status", "approvalStage");
CREATE INDEX "overtime_requests_companyId_status_approvalStage_idx"
  ON "overtime_requests"("companyId", "status", "approvalStage");
