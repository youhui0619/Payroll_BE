-- Drop the legacy role list. Access now comes only from role assignments,
-- extra permissions and the isOwner flag (20261216100000_add_dynamic_roles
-- copied OWNER into isOwner and HR/FINANCE into the hr role).
ALTER TABLE "company_memberships" DROP COLUMN "roles";

DROP TYPE "Role";
