-- Skip-approval permissions: creating a leave, claim, overtime or commission
-- record for another employee is approved at once only for holders of the
-- matching *.skip_approval permission (it used to follow *.approve).
--
-- The starter hr role keeps auto-approving company-wide; keep in step with
-- STARTER_ROLES in src/auth/default-roles.ts. Roles a company created itself
-- are left alone: grant skip-approval there through the roles API.
INSERT INTO "role_permissions" ("roleId", "permission", "scope")
SELECT ro."id", p."permission", p."scope"::"PermissionScope"
FROM "roles" ro
JOIN (VALUES
    ('hr', 'leave.skip_approval', 'COMPANY'),
    ('hr', 'claim.skip_approval', 'COMPANY'),
    ('hr', 'overtime.skip_approval', 'COMPANY'),
    ('hr', 'commission.skip_approval', 'COMPANY')
) AS p("roleKey", "permission", "scope") ON p."roleKey" = ro."key"
ON CONFLICT ("roleId", "permission") DO NOTHING;
