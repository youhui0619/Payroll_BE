import { Global, Injectable, Module } from '@nestjs/common';
import { Membership, Prisma } from '@prisma/client';
import { Database } from '../database.module';
import {
  Actor,
  coverage,
  Coverage,
  coverageWhere,
  hasPermission,
  needsDepartments,
  validGrants,
} from './access';
import { PermissionKey } from './permissions';

type Client = Database | Prisma.TransactionClient;

/**
 * Loads what a member may do and answers permission questions. Code asks
 * about permissions only, never about role names.
 */
@Injectable()
export class AccessService {
  constructor(private db: Database) {}

  /** Builds the actor from the member's active roles and extra grants. */
  async actor(
    membership: Membership,
    client: Client = this.db,
  ): Promise<Actor> {
    const [assignments, extras] = await Promise.all([
      client.membershipRole.findMany({
        where: { membershipId: membership.id, role: { active: true } },
        select: {
          role: {
            select: {
              permissions: { select: { permission: true, scope: true } },
            },
          },
          locations: { select: { locationId: true } },
          departments: { select: { departmentId: true } },
        },
      }),
      client.membershipPermission.findMany({
        where: { membershipId: membership.id },
        select: {
          permission: true,
          scope: true,
          locations: { select: { locationId: true } },
          departments: { select: { departmentId: true } },
        },
      }),
    ]);
    const unit = (row: {
      locations: { locationId: string }[];
      departments: { departmentId: string }[];
    }) => ({
      locationIds: row.locations.map((location) => location.locationId),
      departmentIds: row.departments.map(
        (department) => department.departmentId,
      ),
    });
    return {
      membershipId: membership.id,
      companyId: membership.companyId,
      userId: membership.userId,
      employeeId: membership.employeeId,
      isOwner: membership.isOwner,
      grants: validGrants([
        ...assignments.flatMap((assignment) =>
          assignment.role.permissions.map((grant) => ({
            ...grant,
            ...unit(assignment),
          })),
        ),
        ...extras.map((grant) => ({ ...grant, ...unit(grant) })),
      ]),
    };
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
}

@Global()
@Module({ providers: [AccessService], exports: [AccessService] })
export class AccessModule {}
