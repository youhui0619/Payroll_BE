-- Keep PENDING for editable leave applications and add a distinct submitted
-- approval state. Other request tables retain their existing DRAFT workflow.
CREATE TYPE "RequestStatus_new" AS ENUM (
  'DRAFT',
  'PENDING',
  'PENDING_APPROVAL',
  'PENDING_MANAGER',
  'PENDING_HR',
  'PENDING_FINANCE',
  'APPROVED',
  'REJECTED',
  'CANCELLED',
  'PAID'
);

CREATE TYPE "LeaveApprovalStage" AS ENUM (
  'MANAGER',
  'HR',
  'FINANCE'
);

ALTER TABLE "attendance_adjustments"
  ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "claims"
  ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "leave_requests"
  ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "overtime_requests"
  ALTER COLUMN "status" DROP DEFAULT;

ALTER TABLE "attendance_adjustments"
  ALTER COLUMN "status" TYPE "RequestStatus_new"
  USING ("status"::text::"RequestStatus_new");
ALTER TABLE "attendance_adjustment_events"
  ALTER COLUMN "fromStatus" TYPE "RequestStatus_new"
  USING ("fromStatus"::text::"RequestStatus_new"),
  ALTER COLUMN "toStatus" TYPE "RequestStatus_new"
  USING ("toStatus"::text::"RequestStatus_new");
ALTER TABLE "claims"
  ALTER COLUMN "status" TYPE "RequestStatus_new"
  USING ("status"::text::"RequestStatus_new");
ALTER TABLE "claim_events"
  ALTER COLUMN "status" TYPE "RequestStatus_new"
  USING ("status"::text::"RequestStatus_new");
ALTER TABLE "leave_requests"
  ALTER COLUMN "status" TYPE "RequestStatus_new"
  USING ("status"::text::"RequestStatus_new");
ALTER TABLE "leave_events"
  ALTER COLUMN "status" TYPE "RequestStatus_new"
  USING ("status"::text::"RequestStatus_new");
ALTER TABLE "overtime_requests"
  ALTER COLUMN "status" TYPE "RequestStatus_new"
  USING ("status"::text::"RequestStatus_new");

DROP TYPE "RequestStatus";
ALTER TYPE "RequestStatus_new" RENAME TO "RequestStatus";

ALTER TABLE "leave_requests"
  ADD COLUMN "approvalStage" "LeaveApprovalStage",
  ADD COLUMN "pendingApproverMembershipId" UUID,
  ADD COLUMN "submittedAt" TIMESTAMPTZ(3);

UPDATE "leave_requests"
SET "status" = 'PENDING'
WHERE "status" = 'DRAFT';

UPDATE "leave_events"
SET "status" = 'PENDING'
WHERE "status" = 'DRAFT';

UPDATE "leave_requests"
SET
  "status" = 'PENDING_APPROVAL',
  "approvalStage" = 'MANAGER',
  "submittedAt" = "createdAt"
WHERE "status" = 'PENDING_MANAGER';

UPDATE "leave_requests"
SET
  "status" = 'PENDING_APPROVAL',
  "approvalStage" = 'HR',
  "submittedAt" = "createdAt"
WHERE "status" = 'PENDING_HR';

UPDATE "leave_requests"
SET
  "status" = 'PENDING_APPROVAL',
  "approvalStage" = 'FINANCE',
  "submittedAt" = "createdAt"
WHERE "status" = 'PENDING_FINANCE';

UPDATE "leave_requests"
SET "submittedAt" = "createdAt"
WHERE "status" IN ('APPROVED', 'REJECTED', 'CANCELLED', 'PAID')
  AND "submittedAt" IS NULL;

UPDATE "leave_events"
SET "status" = 'PENDING_APPROVAL'
WHERE "status" IN ('PENDING_MANAGER', 'PENDING_HR', 'PENDING_FINANCE');

UPDATE "leave_requests" AS request
SET "pendingApproverMembershipId" = membership.id
FROM "company_memberships" AS membership
WHERE request."status" = 'PENDING_APPROVAL'
  AND request."approvalStage" = 'MANAGER'
  AND request."managerId" IS NOT NULL
  AND membership."companyId" = request."companyId"
  AND membership."employeeId" = request."managerId"
  AND membership.active = true;

ALTER TABLE "attendance_adjustments"
  ALTER COLUMN "status" SET DEFAULT 'PENDING_MANAGER'::"RequestStatus";
ALTER TABLE "claims"
  ALTER COLUMN "status" SET DEFAULT 'DRAFT'::"RequestStatus";
ALTER TABLE "leave_requests"
  ALTER COLUMN "status" SET DEFAULT 'PENDING'::"RequestStatus";
ALTER TABLE "overtime_requests"
  ALTER COLUMN "status" SET DEFAULT 'DRAFT'::"RequestStatus";

ALTER TABLE "leave_requests"
  ADD CONSTRAINT "leave_requests_pendingApproverMembershipId_fkey"
  FOREIGN KEY ("pendingApproverMembershipId")
  REFERENCES "company_memberships"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE INDEX "leave_requests_companyId_status_approvalStage_idx"
  ON "leave_requests"("companyId", "status", "approvalStage");
