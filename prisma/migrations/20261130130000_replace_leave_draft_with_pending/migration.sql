-- Keep DRAFT for claims, overtime, and attendance requests, but use PENDING
-- for the leave-application pre-submission state.
CREATE TYPE "RequestStatus_new" AS ENUM (
  'DRAFT',
  'PENDING',
  'PENDING_MANAGER',
  'PENDING_HR',
  'PENDING_FINANCE',
  'APPROVED',
  'REJECTED',
  'CANCELLED',
  'PAID'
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

UPDATE "leave_requests"
SET "status" = 'PENDING'
WHERE "status" = 'DRAFT';

UPDATE "leave_events"
SET "status" = 'PENDING'
WHERE "status" = 'DRAFT';

ALTER TABLE "attendance_adjustments"
  ALTER COLUMN "status" SET DEFAULT 'PENDING_MANAGER'::"RequestStatus";
ALTER TABLE "claims"
  ALTER COLUMN "status" SET DEFAULT 'DRAFT'::"RequestStatus";
ALTER TABLE "leave_requests"
  ALTER COLUMN "status" SET DEFAULT 'PENDING'::"RequestStatus";
ALTER TABLE "overtime_requests"
  ALTER COLUMN "status" SET DEFAULT 'DRAFT'::"RequestStatus";
