import { Global, Injectable, Module } from '@nestjs/common';
import { Membership, PermissionScope, Prisma } from '@prisma/client';
import { Database } from '../database.module';
import {
  Actor,
  coverage,
  Coverage,
  CoveredEmployee,
  coverageWhere,
  covers,
  Grant,
  hasPermission,
  needsDepartments,
  validGrants,
} from './access';
import {
  CatalogEntry,
  catalogEntry,
  isPermissionKey,
  PermissionKey,
} from './permissions';

type Client = Database | Prisma.TransactionClient;

const coverageSelect = {
  locations: { select: { locationId: true } },
  departments: { select: { departmentId: true } },
} as const;

/** Selects a member's role assignments and extra permissions. */
export const accessSelect = {
  isOwner: true,
  roleAssignments: {
    select: {
      id: true,
      role: {
        select: {
          id: true,
          key: true,
          name: true,
          active: true,
          permissions: { select: { permission: true, scope: true } },
        },
      },
      ...coverageSelect,
    },
    orderBy: { createdAt: 'asc' },
  },
  extraPermissions: {
    select: { id: true, permission: true, scope: true, ...coverageSelect },
    orderBy: { permission: 'asc' },
  },
} satisfies Prisma.MembershipSelect;

type AccessRow = Prisma.MembershipGetPayload<{ select: typeof accessSelect }>;

const unit = (row: {
  locations: { locationId: string }[];
  departments: { departmentId: string }[];
}) => ({
  locationIds: row.locations.map((location) => location.locationId),
  departmentIds: row.departments.map((department) => department.departmentId),
});

/** What a member may do, as returned by the API. */
export type AccessSummary = {
  isOwner: boolean;
  roles: {
    assignmentId: string;
    roleId: string;
    key: string;
    name: string;
    active: boolean;
    locationIds: string[];
    departmentIds: string[];
  }[];
  extraPermissions: GrantView[];
  /** Effective grants from active roles and extra permissions. */
  permissions: GrantView[];
};

/**
 * A grant as the API shows it: the same fields as `GET /permissions`, plus
 * the scope and the branches/departments it covers.
 */
export type GrantView = CatalogEntry & {
  scope: PermissionScope;
  locationIds: readonly string[];
  departmentIds: readonly string[];
};

const grantView = ({
  permission,
  ...grant
}: Omit<Grant, 'permission'> & { permission: string }): GrantView[] =>
  isPermissionKey(permission)
    ? [{ ...catalogEntry(permission), ...grant }]
    : [];

/** Effective grants from active roles and extra permissions. */
export function grantsOf(row: AccessRow): Grant[] {
  return validGrants([
    ...row.roleAssignments
      .filter((assignment) => assignment.role.active)
      .flatMap((assignment) =>
        assignment.role.permissions.map((grant) => ({
          ...grant,
          ...unit(assignment),
        })),
      ),
    ...row.extraPermissions.map((grant) => ({ ...grant, ...unit(grant) })),
  ]);
}

/** API view of a member's access. */
export function summarize(row: AccessRow): AccessSummary {
  return {
    isOwner: row.isOwner,
    roles: row.roleAssignments.map((assignment) => ({
      assignmentId: assignment.id,
      roleId: assignment.role.id,
      key: assignment.role.key,
      name: assignment.role.name,
      active: assignment.role.active,
      ...unit(assignment),
    })),
    extraPermissions: row.extraPermissions.flatMap((grant) =>
      grantView({
        permission: grant.permission,
        scope: grant.scope,
        ...unit(grant),
      }),
    ),
    permissions: grantsOf(row).flatMap(grantView),
  };
}

/**
 * Loads what a member may do and answers permission questions. Code asks
 * about permissions only, never about role names.
 */
@Injectable()
export class AccessService {
  constructor(private db: Database) {}

  private async load(membershipId: string, client: Client) {
    return client.membership.findUniqueOrThrow({
      where: { id: membershipId },
      select: accessSelect,
    });
  }

  /** Builds the actor from the member's active roles and extra grants. */
  async actor(
    membership: Membership,
    client: Client = this.db,
  ): Promise<Actor> {
    const row = await this.load(membership.id, client);
    return {
      membershipId: membership.id,
      companyId: membership.companyId,
      userId: membership.userId,
      employeeId: membership.employeeId,
      isOwner: row.isOwner,
      grants: grantsOf(row),
    };
  }

  /** API view of a member's roles, extra permissions and effective grants. */
  async summary(
    membershipId: string,
    client: Client = this.db,
  ): Promise<AccessSummary> {
    return summarize(await this.load(membershipId, client));
  }

  /** Holds the permission at any scope. */
  can(actor: Actor, permission: PermissionKey) {
    return hasPermission(actor, permission);
  }

  /** Employees the permission reaches. */
  async coverage(
    actor: Actor,
    permission: PermissionKey,
    client: Client = this.db,
  ): Promise<Coverage> {
    const departments = needsDepartments(actor, permission)
      ? await client.department.findMany({
          where: { companyId: actor.companyId },
          select: {
            id: true,
            parentDepartmentId: true,
            headOfDepartmentId: true,
          },
        })
      : [];
    return coverage(actor, permission, departments);
  }

  /** Prisma filter for the company's employees the permission reaches. */
  async employeeWhere(
    actor: Actor,
    permission: PermissionKey,
    client: Client = this.db,
  ): Promise<Prisma.EmployeeWhereInput> {
    return {
      companyId: actor.companyId,
      ...coverageWhere(await this.coverage(actor, permission, client)),
    };
  }

  /** The permission reaches this employee (using their current manager, department and location). */
  async canFor(
    actor: Actor,
    permission: PermissionKey,
    employeeId: string,
    client: Client = this.db,
  ) {
    if (actor.isOwner) return true;
    if (!hasPermission(actor, permission)) return false;
    const scope = await this.coverage(actor, permission, client);
    if (scope.kind === 'all') return true;
    if (scope.kind === 'none') return false;
    // An OWN grant for this employee answers without a query.
    if (
      scope.rules.some(
        (rule) => rule.kind === 'employee' && rule.employeeId === employeeId,
      )
    )
      return true;
    return (
      (await client.employee.count({
        where: {
          AND: [
            { companyId: actor.companyId, id: employeeId },
            coverageWhere(scope),
          ],
        },
      })) > 0
    );
  }

  /**
   * Active members whose permission reaches the employee, owners included;
   * the employee's own login is left out. Used to find approvers.
   */
  async holders(
    companyId: string,
    permission: PermissionKey,
    employee: CoveredEmployee,
    client: Client = this.db,
  ): Promise<{ membershipId: string; userId: string }[]> {
    const rows = await client.membership.findMany({
      where: {
        companyId,
        active: true,
        user: { active: true },
        OR: [{ employeeId: null }, { employeeId: { not: employee.id } }],
      },
      select: { id: true, userId: true, employeeId: true, ...accessSelect },
    });
    const actors: Actor[] = rows.map((row) => ({
      membershipId: row.id,
      companyId,
      userId: row.userId,
      employeeId: row.employeeId,
      isOwner: row.isOwner,
      grants: grantsOf(row),
    }));
    const departments = actors.some((actor) =>
      needsDepartments(actor, permission),
    )
      ? await client.department.findMany({
          where: { companyId },
          select: {
            id: true,
            parentDepartmentId: true,
            headOfDepartmentId: true,
          },
        })
      : [];
    return actors
      .filter((actor) =>
        covers(coverage(actor, permission, departments), employee),
      )
      .map((actor) => ({
        membershipId: actor.membershipId,
        userId: actor.userId,
      }));
  }
}

@Global()
@Module({ providers: [AccessService], exports: [AccessService] })
export class AccessModule {}
