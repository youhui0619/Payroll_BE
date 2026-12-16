-- Dynamic roles and permissions.
--
-- Roles are company-defined bundles of permissions (keys from
-- src/auth/permissions.ts). Members get roles, optionally limited to selected
-- work locations (branches) and departments, plus extra per-member grants.
-- company_memberships.roles and the "Role" enum stay until a later cleanup
-- migration, so this migration only adds.
--
-- Requires PostgreSQL 13+ for gen_random_uuid().

-- CreateEnum
CREATE TYPE "PermissionScope" AS ENUM ('OWN', 'DIRECT_REPORTS', 'HEADED_DEPARTMENTS', 'ASSIGNED', 'COMPANY');

-- AlterTable
ALTER TABLE "company_memberships" ADD COLUMN     "isOwner" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "roles" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "defaultForNewUsers" BOOLEAN NOT NULL DEFAULT false,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "roles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "role_permissions" (
    "roleId" UUID NOT NULL,
    "permission" TEXT NOT NULL,
    "scope" "PermissionScope" NOT NULL,

    CONSTRAINT "role_permissions_pkey" PRIMARY KEY ("roleId","permission")
);

-- CreateTable
CREATE TABLE "membership_roles" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "membershipId" UUID NOT NULL,
    "roleId" UUID NOT NULL,
    "createdBy" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "membership_roles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "membership_role_locations" (
    "membershipRoleId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "locationId" UUID NOT NULL,

    CONSTRAINT "membership_role_locations_pkey" PRIMARY KEY ("membershipRoleId","locationId")
);

-- CreateTable
CREATE TABLE "membership_role_departments" (
    "membershipRoleId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "departmentId" UUID NOT NULL,

    CONSTRAINT "membership_role_departments_pkey" PRIMARY KEY ("membershipRoleId","departmentId")
);

-- CreateTable
CREATE TABLE "membership_permissions" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "membershipId" UUID NOT NULL,
    "permission" TEXT NOT NULL,
    "scope" "PermissionScope" NOT NULL,
    "createdBy" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "membership_permissions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "membership_permission_locations" (
    "membershipPermissionId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "locationId" UUID NOT NULL,

    CONSTRAINT "membership_permission_locations_pkey" PRIMARY KEY ("membershipPermissionId","locationId")
);

-- CreateTable
CREATE TABLE "membership_permission_departments" (
    "membershipPermissionId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "departmentId" UUID NOT NULL,

    CONSTRAINT "membership_permission_departments_pkey" PRIMARY KEY ("membershipPermissionId","departmentId")
);

-- CreateIndex
CREATE UNIQUE INDEX "roles_companyId_id_key" ON "roles"("companyId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "roles_companyId_key_key" ON "roles"("companyId", "key");

-- CreateIndex
CREATE INDEX "membership_roles_companyId_roleId_idx" ON "membership_roles"("companyId", "roleId");

-- CreateIndex
CREATE UNIQUE INDEX "membership_roles_membershipId_roleId_key" ON "membership_roles"("membershipId", "roleId");

-- CreateIndex
CREATE UNIQUE INDEX "membership_permissions_membershipId_permission_key" ON "membership_permissions"("membershipId", "permission");

-- AddForeignKey
ALTER TABLE "roles" ADD CONSTRAINT "roles_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "role_permissions" ADD CONSTRAINT "role_permissions_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "roles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "membership_roles" ADD CONSTRAINT "membership_roles_membershipId_fkey" FOREIGN KEY ("membershipId") REFERENCES "company_memberships"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "membership_roles" ADD CONSTRAINT "membership_roles_companyId_roleId_fkey" FOREIGN KEY ("companyId", "roleId") REFERENCES "roles"("companyId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "membership_role_locations" ADD CONSTRAINT "membership_role_locations_membershipRoleId_fkey" FOREIGN KEY ("membershipRoleId") REFERENCES "membership_roles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "membership_role_locations" ADD CONSTRAINT "membership_role_locations_companyId_locationId_fkey" FOREIGN KEY ("companyId", "locationId") REFERENCES "work_locations"("companyId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "membership_role_departments" ADD CONSTRAINT "membership_role_departments_membershipRoleId_fkey" FOREIGN KEY ("membershipRoleId") REFERENCES "membership_roles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "membership_role_departments" ADD CONSTRAINT "membership_role_departments_companyId_departmentId_fkey" FOREIGN KEY ("companyId", "departmentId") REFERENCES "departments"("companyId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "membership_permissions" ADD CONSTRAINT "membership_permissions_membershipId_fkey" FOREIGN KEY ("membershipId") REFERENCES "company_memberships"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "membership_permission_locations" ADD CONSTRAINT "membership_permission_locations_membershipPermissionId_fkey" FOREIGN KEY ("membershipPermissionId") REFERENCES "membership_permissions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "membership_permission_locations" ADD CONSTRAINT "membership_permission_locations_companyId_locationId_fkey" FOREIGN KEY ("companyId", "locationId") REFERENCES "work_locations"("companyId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "membership_permission_departments" ADD CONSTRAINT "membership_permission_departments_membershipPermissionId_fkey" FOREIGN KEY ("membershipPermissionId") REFERENCES "membership_permissions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "membership_permission_departments" ADD CONSTRAINT "membership_permission_departments_companyId_departmentId_fkey" FOREIGN KEY ("companyId", "departmentId") REFERENCES "departments"("companyId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------
-- Backfill
-- ---------------------------------------------------------------------------

-- Starter roles for every existing company. They are ordinary roles; keep in
-- step with STARTER_ROLES in src/auth/default-roles.ts.
INSERT INTO "roles" ("id", "companyId", "key", "name", "description", "defaultForNewUsers", "updatedAt")
SELECT gen_random_uuid(), c."id", r."key", r."name", r."description", r."defaultForNewUsers", CURRENT_TIMESTAMP
FROM "companies" c
CROSS JOIN (VALUES
    ('hr', 'HR', 'Company-wide HR and payroll administration.', false),
    ('employee', 'Employee', 'Self-service for your own attendance, leave, claims, overtime and payslips.', true),
    ('line_manager', 'Line Manager', 'View and approve requests from direct reports.', false)
) AS r("key", "name", "description", "defaultForNewUsers");

INSERT INTO "role_permissions" ("roleId", "permission", "scope")
SELECT ro."id", p."permission", p."scope"::"PermissionScope"
FROM "roles" ro
JOIN (VALUES
    ('hr', 'organization.manage', 'COMPANY'),
    ('hr', 'employee.view', 'COMPANY'),
    ('hr', 'employee.manage', 'COMPANY'),
    ('hr', 'employee.import', 'COMPANY'),
    ('hr', 'employee.export', 'COMPANY'),
    ('hr', 'employee.account.manage', 'COMPANY'),
    ('hr', 'employee.salary.view', 'COMPANY'),
    ('hr', 'employee.salary.manage', 'COMPANY'),
    ('hr', 'attendance.clock', 'OWN'),
    ('hr', 'attendance.view', 'COMPANY'),
    ('hr', 'attendance.correct', 'COMPANY'),
    ('hr', 'attendance.adjustment.apply', 'OWN'),
    ('hr', 'attendance.adjustment.approve', 'COMPANY'),
    ('hr', 'leave.policy.manage', 'COMPANY'),
    ('hr', 'leave.entitlement.manage', 'COMPANY'),
    ('hr', 'leave.view', 'COMPANY'),
    ('hr', 'leave.apply', 'OWN'),
    ('hr', 'leave.apply_on_behalf', 'COMPANY'),
    ('hr', 'leave.approve', 'COMPANY'),
    ('hr', 'claim.type.manage', 'COMPANY'),
    ('hr', 'claim.view', 'COMPANY'),
    ('hr', 'claim.apply', 'OWN'),
    ('hr', 'claim.apply_on_behalf', 'COMPANY'),
    ('hr', 'claim.approve', 'COMPANY'),
    ('hr', 'claim.pay', 'COMPANY'),
    ('hr', 'overtime.view', 'COMPANY'),
    ('hr', 'overtime.apply', 'OWN'),
    ('hr', 'overtime.apply_on_behalf', 'COMPANY'),
    ('hr', 'overtime.approve', 'COMPANY'),
    ('hr', 'commission.view', 'COMPANY'),
    ('hr', 'commission.manage', 'COMPANY'),
    ('hr', 'commission.approve', 'COMPANY'),
    ('hr', 'payroll.view', 'COMPANY'),
    ('hr', 'payroll.run.prepare', 'COMPANY'),
    ('hr', 'payroll.run.approve', 'COMPANY'),
    ('hr', 'payroll.run.publish', 'COMPANY'),
    ('hr', 'payroll.run.pay', 'COMPANY'),
    ('hr', 'payroll.profile.view', 'COMPANY'),
    ('hr', 'payroll.profile.manage', 'COMPANY'),
    ('hr', 'statutory.view', 'COMPANY'),
    ('hr', 'payslip.view', 'COMPANY'),
    ('hr', 'report.view', 'COMPANY'),
    ('hr', 'settings.manage', 'COMPANY'),
    ('employee', 'attendance.clock', 'OWN'),
    ('employee', 'attendance.view', 'OWN'),
    ('employee', 'attendance.adjustment.apply', 'OWN'),
    ('employee', 'employee.view', 'OWN'),
    ('employee', 'leave.view', 'OWN'),
    ('employee', 'leave.apply', 'OWN'),
    ('employee', 'claim.view', 'OWN'),
    ('employee', 'claim.apply', 'OWN'),
    ('employee', 'overtime.view', 'OWN'),
    ('employee', 'overtime.apply', 'OWN'),
    ('employee', 'payslip.view', 'OWN'),
    ('line_manager', 'employee.view', 'DIRECT_REPORTS'),
    ('line_manager', 'attendance.view', 'DIRECT_REPORTS'),
    ('line_manager', 'attendance.adjustment.approve', 'DIRECT_REPORTS'),
    ('line_manager', 'leave.view', 'DIRECT_REPORTS'),
    ('line_manager', 'leave.approve', 'DIRECT_REPORTS'),
    ('line_manager', 'claim.view', 'DIRECT_REPORTS'),
    ('line_manager', 'claim.approve', 'DIRECT_REPORTS'),
    ('line_manager', 'overtime.view', 'DIRECT_REPORTS'),
    ('line_manager', 'overtime.approve', 'DIRECT_REPORTS')
) AS p("roleKey", "permission", "scope") ON p."roleKey" = ro."key";

-- Owners become the isOwner flag.
UPDATE "company_memberships" SET "isOwner" = true WHERE 'OWNER' = ANY("roles");

-- HR and FINANCE members get the hr role.
INSERT INTO "membership_roles" ("id", "companyId", "membershipId", "roleId")
SELECT gen_random_uuid(), m."companyId", m."id", ro."id"
FROM "company_memberships" m
JOIN "roles" ro ON ro."companyId" = m."companyId" AND ro."key" = 'hr'
WHERE m."roles" && ARRAY['HR', 'FINANCE']::"Role"[];

-- Every member linked to an employee (or holding EMPLOYEE) keeps today's
-- self-service access through the employee role.
INSERT INTO "membership_roles" ("id", "companyId", "membershipId", "roleId")
SELECT gen_random_uuid(), m."companyId", m."id", ro."id"
FROM "company_memberships" m
JOIN "roles" ro ON ro."companyId" = m."companyId" AND ro."key" = 'employee'
WHERE m."employeeId" IS NOT NULL OR 'EMPLOYEE' = ANY(m."roles");

-- Members who manage active employees keep approving their direct reports.
INSERT INTO "membership_roles" ("id", "companyId", "membershipId", "roleId")
SELECT gen_random_uuid(), m."companyId", m."id", ro."id"
FROM "company_memberships" m
JOIN "roles" ro ON ro."companyId" = m."companyId" AND ro."key" = 'line_manager'
WHERE m."employeeId" IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM "employees" e
    WHERE e."companyId" = m."companyId"
      AND e."managerId" = m."employeeId"
      AND e."active" = true
  );
