-- Canonicalize policy codes and employee assignments so matching is stable.
-- If a company has both "AL" and "AL ", keep the exact/shortest code row and
-- move existing ledger/request references before removing the duplicate.
CREATE TEMP TABLE "_leave_policy_code_map" ON COMMIT DROP AS
WITH normalized AS (
  SELECT
    id,
    "companyId",
    code,
    UPPER(BTRIM(code)) AS normalized_code,
    ROW_NUMBER() OVER (
      PARTITION BY "companyId", UPPER(BTRIM(code))
      ORDER BY
        (code = UPPER(BTRIM(code))) DESC,
        LENGTH(code),
        id
    ) AS row_number
  FROM "leave_policies"
), canonical AS (
  SELECT "companyId", normalized_code, id AS canonical_id
  FROM normalized
  WHERE row_number = 1
)
SELECT duplicate.id AS duplicate_id, canonical.canonical_id
FROM normalized AS duplicate
JOIN canonical
  ON canonical."companyId" = duplicate."companyId"
 AND canonical.normalized_code = duplicate.normalized_code
WHERE duplicate.row_number > 1;

UPDATE "leave_ledger" AS ledger
SET "policyId" = mapping.canonical_id
FROM "_leave_policy_code_map" AS mapping
WHERE ledger."policyId" = mapping.duplicate_id;

UPDATE "leave_requests" AS request
SET "policyId" = mapping.canonical_id
FROM "_leave_policy_code_map" AS mapping
WHERE request."policyId" = mapping.duplicate_id;

DELETE FROM "leave_policies" AS policy
USING "_leave_policy_code_map" AS mapping
WHERE policy.id = mapping.duplicate_id;

UPDATE "leave_policies"
SET code = UPPER(BTRIM(code));

UPDATE "employees" AS employee
SET "leavePolicyCodes" = COALESCE(
  ARRAY(
    SELECT normalized_code
    FROM (
      SELECT DISTINCT UPPER(BTRIM(code)) AS normalized_code
      FROM unnest(employee."leavePolicyCodes") AS code
      WHERE BTRIM(code) <> ''
    ) AS codes
    ORDER BY normalized_code
  ),
  ARRAY[]::TEXT[]
);
