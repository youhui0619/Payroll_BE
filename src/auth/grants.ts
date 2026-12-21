import { PermissionScope, Prisma } from '@prisma/client';
import { fail } from '../common/domain';
import { Actor, canGrant } from './access';
import { isPermissionKey, PermissionKey, scopeAllowed } from './permissions';

type Tx = Prisma.TransactionClient;

type Coverage = { locationIds?: string[]; departmentIds?: string[] };

const ids = (values?: string[]) => [...new Set(values ?? [])].sort();

/** Same coverage, ignoring order. */
export function sameCoverage(a: Coverage, b: Coverage) {
  return (
    ids(a.locationIds).join() === ids(b.locationIds).join() &&
    ids(a.departmentIds).join() === ids(b.departmentIds).join()
  );
}

/**
 * Rejects grants with a scope the permission does not allow, and grants the
 * actor may not hand out (see canGrant).
 */
export function assertGrantable(
  actor: Actor,
  grants: readonly { permission: string; scope: PermissionScope }[],
) {
  for (const grant of grants) {
    if (!isPermissionKey(grant.permission))
      fail('UNKNOWN_PERMISSION', `Unknown permission ${grant.permission}.`);
    if (!scopeAllowed(grant.permission, grant.scope))
      fail(
        'INVALID_SCOPE',
        `${grant.permission} cannot use scope ${grant.scope}.`,
      );
    if (!canGrant(actor, grant.permission, grant.scope))
      fail(
        'PERMISSION_NOT_GRANTABLE',
        `You cannot grant ${grant.permission} at scope ${grant.scope}.`,
        403,
      );
  }
}

/** Rejects work locations or departments that are not the company's. */
export async function assertCoverageExists(
  tx: Tx,
  companyId: string,
  coverage: readonly Coverage[],
) {
  const locationIds = [
    ...new Set(coverage.flatMap((c) => c.locationIds ?? [])),
  ];
  const departmentIds = [
    ...new Set(coverage.flatMap((c) => c.departmentIds ?? [])),
  ];
  if (
    locationIds.length &&
    (await tx.workLocation.count({
      where: { companyId, id: { in: locationIds } },
    })) !== locationIds.length
  )
    fail('INVALID_LOCATION', 'A selected work location was not found.');
  if (
    departmentIds.length &&
    (await tx.department.count({
      where: { companyId, id: { in: departmentIds } },
    })) !== departmentIds.length
  )
    fail('INVALID_DEPARTMENT', 'A selected department was not found.');
}

const coverageCreate = (companyId: string, coverage: Coverage) => ({
  locations: {
    createMany: {
      data: ids(coverage.locationIds).map((locationId) => ({
        companyId,
        locationId,
      })),
    },
  },
  departments: {
    createMany: {
      data: ids(coverage.departmentIds).map((departmentId) => ({
        companyId,
        departmentId,
      })),
    },
  },
});

/** Replaces a member's role assignments. */
export async function replaceRoleAssignments(
  tx: Tx,
  companyId: string,
  membershipId: string,
  createdBy: string,
  assignments: readonly ({ roleId: string } & Coverage)[],
) {
  await tx.membershipRole.deleteMany({ where: { membershipId } });
  for (const assignment of assignments)
    await tx.membershipRole.create({
      data: {
        companyId,
        membershipId,
        roleId: assignment.roleId,
        createdBy,
        ...coverageCreate(companyId, assignment),
      },
    });
}

/** Replaces a member's extra permissions. */
export async function replaceExtraPermissions(
  tx: Tx,
  companyId: string,
  membershipId: string,
  createdBy: string,
  grants: readonly ({
    permission: PermissionKey;
    scope: PermissionScope;
  } & Coverage)[],
) {
  await tx.membershipPermission.deleteMany({ where: { membershipId } });
  for (const grant of grants) {
    if (grant.scope !== 'ASSIGNED' && !sameCoverage(grant, {}))
      fail(
        'COVERAGE_NOT_ALLOWED',
        'Work locations and departments only apply to scope ASSIGNED.',
      );
    await tx.membershipPermission.create({
      data: {
        companyId,
        membershipId,
        permission: grant.permission,
        scope: grant.scope,
        createdBy,
        ...coverageCreate(companyId, grant),
      },
    });
  }
}

/** Gives a new member the company's active default roles. Returns them. */
export async function assignDefaultRoles(
  tx: Tx,
  companyId: string,
  membershipId: string,
  createdBy: string | null,
) {
  const roles = await tx.role.findMany({
    where: { companyId, active: true, defaultForNewUsers: true },
    select: { id: true, key: true, name: true },
    orderBy: { name: 'asc' },
  });
  if (roles.length)
    await tx.membershipRole.createMany({
      data: roles.map((role) => ({
        companyId,
        membershipId,
        roleId: role.id,
        createdBy,
      })),
    });
  return roles;
}
