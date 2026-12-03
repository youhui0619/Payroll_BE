-- Overtime uses PENDING for requests awaiting manager or HR review.
UPDATE "overtime_requests"
SET "status" = 'PENDING'
WHERE "status" = 'PENDING_APPROVAL';
