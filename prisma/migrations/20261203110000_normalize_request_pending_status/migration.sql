-- Use PENDING for every active approval workflow. submittedAt and approvalStage
-- distinguish submitted requests from editable drafts where both use PENDING.
UPDATE "leave_requests"
SET "status" = 'PENDING'
WHERE "status" = 'PENDING_APPROVAL';

UPDATE "leave_events"
SET "status" = 'PENDING'
WHERE "status" = 'PENDING_APPROVAL';

UPDATE "claims"
SET "status" = 'PENDING'
WHERE "status" = 'PENDING_APPROVAL';

UPDATE "claim_events"
SET "status" = 'PENDING'
WHERE "status" = 'PENDING_APPROVAL';

UPDATE "attendance_adjustments"
SET "status" = 'PENDING'
WHERE "status" = 'PENDING_APPROVAL';

UPDATE "attendance_adjustment_events"
SET "fromStatus" = 'PENDING'
WHERE "fromStatus" = 'PENDING_APPROVAL';

UPDATE "attendance_adjustment_events"
SET "toStatus" = 'PENDING'
WHERE "toStatus" = 'PENDING_APPROVAL';

UPDATE "overtime_requests"
SET "status" = 'PENDING'
WHERE "status" = 'PENDING_APPROVAL';

UPDATE "commission_payroll_records"
SET "status" = 'PENDING'
WHERE "status" = 'PENDING_APPROVAL';

ALTER TABLE "attendance_adjustments"
  ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "claims"
  ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "leave_requests"
  ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "overtime_requests"
  ALTER COLUMN "status" DROP DEFAULT;

CREATE TYPE "RequestStatus_new" AS ENUM (
  'PENDING',
  'APPROVED',
  'REJECTED',
  'CANCELLED',
  'PAID'
);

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

ALTER TABLE "attendance_adjustments"
  ALTER COLUMN "status" SET DEFAULT 'PENDING'::"RequestStatus";
ALTER TABLE "claims"
  ALTER COLUMN "status" SET DEFAULT 'PENDING'::"RequestStatus";
ALTER TABLE "leave_requests"
  ALTER COLUMN "status" SET DEFAULT 'PENDING'::"RequestStatus";
ALTER TABLE "overtime_requests"
  ALTER COLUMN "status" SET DEFAULT 'PENDING'::"RequestStatus";

ALTER TABLE "commission_payroll_records"
  ALTER COLUMN "status" SET DEFAULT 'PENDING';
