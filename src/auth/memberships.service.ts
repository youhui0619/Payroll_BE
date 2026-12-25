import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Membership, Prisma } from '@prisma/client';
import { isUUID } from 'class-validator';
import { Database } from '../database.module';
import { hashPassword } from './password';
import { audit, fail } from '../common/domain';
import { paginated } from '../common/page.dto';
import {
  ACTIVE_STATUS_VALUES,
  makeStatusCounts,
} from '../common/status-summary';
import {
  CreateMemberDto,
  UserQueryDto,
  SetOwnerDto,
  UpdateMemberDto,
} from './memberships.dto';
import { membershipSelection, membershipView } from './memberships.selection';
import { Actor } from './access';
import {
  MemberGrant,
  MemberPermissionDto,
  RoleAssignmentDto,
  toGrant,
  SetMemberPermissionsDto,
  SetMemberRolesDto,
} from './access.dto';
import {
  assertCoverageExists,
  assertGrantable,
  assignDefaultRoles,
  replaceExtraPermissions,
  replaceRoleAssignments,
  sameCoverage,
} from './grants';

type Tx = Prisma.TransactionClient;
type Target = Prisma.MembershipGetPayload<{
  select: typeof membershipSelection;
}>;

const serializable = { isolationLevel: 'Serializable' as const };

/**
 * Company members (logins) and their access: owner flag, role assignments
 * limited to branches/departments, and extra permissions.
 */
@Injectable()
export class MembershipsService {
  constructor(private db: Database) {}

  async list(m: Membership, q: UserQueryDto) {
    const search = q.search?.trim();
    const baseWhere: Prisma.MembershipWhereInput = {
      companyId: m.companyId,
      ...(q.roleId ? { roleAssignments: { some: { roleId: q.roleId } } } : {}),
      ...(q.isOwner !== undefined ? { isOwner: q.isOwner } : {}),
      ...(search
        ? {
            OR: [
              // The API speaks in user ids; the id column is a UUID, so only
              // compare a search that is one.
              ...(isUUID(search) ? [{ userId: search }] : []),
              { user: { email: { contains: search, mode: 'insensitive' } } },
              {
                user: { fullName: { contains: search, mode: 'insensitive' } },
              },
            ],
          }
        : {}),
    };
    const where = {
      ...baseWhere,
      ...(q.active !== undefined ? { active: q.active } : {}),
    };
    const [rows, total] = await this.db.$transaction([
      this.db.membership.findMany({
        where,
        select: membershipSelection,
        orderBy: { id: 'asc' },
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
      this.db.membership.count({ where }),
    ]);
    const statusCountValues = await Promise.all(
      ACTIVE_STATUS_VALUES.map((status) =>
        this.db.membership.count({
          where: { ...baseWhere, active: status === 'ACTIVE' },
        }),
      ),
    );
    return paginated(rows.map(membershipView), total, q, {
      summary: {
        statusCounts: makeStatusCounts(ACTIVE_STATUS_VALUES, statusCountValues),
      },
    });
  }

  async get(m: Membership, id: string) {
    return { data: membershipView(await this.find(this.db, m, id)) };
  }

  async create(m: Membership, actor: Actor, d: CreateMemberDto) {
    const passwordHash = await hashPassword(d.password);
    return this.db.$transaction(async (tx) => {
      if (d.employeeId) {
        const employee = await tx.employee.findFirst({
          where: { companyId: m.companyId, id: d.employeeId, active: true },
        });
        if (!employee)
          throw new NotFoundException('Active employee not found.');
      }
      const existing = await tx.user.findUnique({
        where: { email: d.email },
      });
      if (existing)
        fail(
          'ACCOUNT_EXISTS',
          'This email is already registered. Existing accounts cannot be attached through this endpoint.',
          409,
        );
      const user = await tx.user.create({
        data: { email: d.email, fullName: d.fullName, passwordHash },
      });
      const membership = await tx.membership.create({
        data: {
          companyId: m.companyId,
          userId: user.id,
          employeeId: d.employeeId,
        },
        select: { id: true },
      });
      if (d.roles === undefined)
        await assignDefaultRoles(tx, m.companyId, membership.id, m.userId);
      else await this.writeRoles(tx, m, actor, membership.id, [], d.roles);
      if (d.permissions?.length)
        await this.writePermissions(
          tx,
          m,
          actor,
          membership.id,
          [],
          d.permissions.map(toGrant),
        );
      await audit(tx, m, 'MEMBERSHIP_CREATED', membership.id);
      return {
        data: membershipView(await this.find(tx, m, membership.id)),
      };
    }, serializable);
  }

  /**
   * Name and active flag, plus roles and extra permissions when sent, all in
   * one transaction so a refused change leaves the user unchanged. Owner has
   * its own endpoint.
   */
  async update(m: Membership, actor: Actor, id: string, d: UpdateMemberDto) {
    return this.db.$transaction(async (tx) => {
      const changesAccess =
        d.roles !== undefined || d.permissions !== undefined;
      const row = changesAccess
        ? await this.findForAccessChange(tx, m, actor, id)
        : await this.find(tx, m, id);
      if (row.isOwner && !actor.isOwner)
        throw new ForbiddenException('Only an owner can change an owner.');
      if (d.active === false && row.active) {
        if (row.userId === m.userId)
          fail(
            'SELF_ACCESS_REMOVAL',
            'Another administrator must deactivate your access.',
            409,
          );
        if (row.isOwner) await this.assertAnotherOwner(tx, m, id);
      }
      if (d.fullName !== undefined)
        await tx.user.update({
          where: { id: row.userId },
          data: { fullName: d.fullName },
        });
      if (d.active !== undefined)
        await tx.membership.update({
          where: { id },
          data: { active: d.active },
        });
      if (d.roles) await this.applyRoles(tx, m, actor, id, row, d.roles);
      if (d.permissions)
        await this.applyPermissions(tx, m, actor, id, row, d.permissions);
      if (d.active !== undefined || d.fullName !== undefined)
        await audit(tx, m, 'MEMBERSHIP_UPDATED', id, {
          ...(d.active !== undefined ? { active: d.active } : {}),
          ...(d.fullName !== undefined ? { fullName: true } : {}),
        });
      return { data: membershipView(await this.find(tx, m, id)) };
    }, serializable);
  }

  /**
   * Switches the user between active and inactive, like the other modules'
   * deactivate endpoints, with the same rules as PATCH { active }.
   */
  async toggleActive(m: Membership, actor: Actor, id: string) {
    const row = await this.find(this.db, m, id);
    return this.update(m, actor, id, { active: !row.active });
  }

  async setRoles(
    m: Membership,
    actor: Actor,
    id: string,
    d: SetMemberRolesDto,
  ) {
    return this.db.$transaction(async (tx) => {
      const row = await this.findForAccessChange(tx, m, actor, id);
      await this.applyRoles(tx, m, actor, id, row, d.roles);
      return { data: membershipView(await this.find(tx, m, id)) };
    }, serializable);
  }

  async setPermissions(
    m: Membership,
    actor: Actor,
    id: string,
    d: SetMemberPermissionsDto,
  ) {
    return this.db.$transaction(async (tx) => {
      const row = await this.findForAccessChange(tx, m, actor, id);
      await this.applyPermissions(tx, m, actor, id, row, d.permissions);
      return { data: membershipView(await this.find(tx, m, id)) };
    }, serializable);
  }

  /** Replaces the user's roles and records it. The caller checked who may. */
  private async applyRoles(
    tx: Tx,
    m: Membership,
    actor: Actor,
    id: string,
    row: Target,
    roles: RoleAssignmentDto[],
  ) {
    // Only these fields are saved; entries sent back from GET carry more.
    const next = roles.map(({ roleId, locationIds, departmentIds }) => ({
      roleId,
      locationIds,
      departmentIds,
    }));
    await this.writeRoles(tx, m, actor, id, row.roleAssignments, next);
    await audit(tx, m, 'MEMBERSHIP_ROLES_UPDATED', id, {
      before: row.roleAssignments.map((a) => a.role.id),
      after: next.map((a) => a.roleId),
    });
  }

  /** Replaces the user's extra permissions and records it. The caller checked who may. */
  private async applyPermissions(
    tx: Tx,
    m: Membership,
    actor: Actor,
    id: string,
    row: Target,
    permissions: MemberPermissionDto[],
  ) {
    const next = permissions.map(toGrant);
    await this.writePermissions(
      tx,
      m,
      actor,
      id,
      row.extraPermissions.map((grant) => ({
        permission: grant.permission,
        scope: grant.scope,
        locationIds: grant.locations.map((l) => l.locationId),
        departmentIds: grant.departments.map((dep) => dep.departmentId),
      })),
      next,
    );
    await audit(tx, m, 'MEMBERSHIP_PERMISSIONS_UPDATED', id, {
      before: row.extraPermissions.map((g) => `${g.permission}@${g.scope}`),
      after: next.map((g) => `${g.permission}@${g.scope}`),
    });
  }

  /** Grants or removes owner. Only owners may do this; at least one active owner remains. */
  async setOwner(m: Membership, actor: Actor, id: string, d: SetOwnerDto) {
    if (!actor.isOwner)
      throw new ForbiddenException('Only an owner can change owners.');
    return this.db.$transaction(async (tx) => {
      const row = await this.find(tx, m, id);
      if (!d.isOwner && row.isOwner) {
        if (row.userId === m.userId)
          fail(
            'SELF_ACCESS_REMOVAL',
            'Another owner must remove your owner access.',
            409,
          );
        if (row.active) await this.assertAnotherOwner(tx, m, id);
      }
      await tx.membership.update({
        where: { id },
        data: { isOwner: d.isOwner },
      });
      await audit(tx, m, d.isOwner ? 'OWNER_GRANTED' : 'OWNER_REMOVED', id);
      return { data: membershipView(await this.find(tx, m, id)) };
    }, serializable);
  }

  /** The membership behind a user id in this company; the API speaks in user ids. */
  async idFor(m: Membership, userId: string) {
    const row = await this.db.membership.findUnique({
      where: { companyId_userId: { companyId: m.companyId, userId } },
      select: { id: true },
    });
    if (!row) throw new NotFoundException();
    return row.id;
  }

  private async find(tx: Tx | Database, m: Membership, id: string) {
    const row = await tx.membership.findFirst({
      where: { id, companyId: m.companyId },
      select: membershipSelection,
    });
    if (!row) throw new NotFoundException();
    return row;
  }

  /** Nobody changes their own access, and only owners change an owner's. */
  private async findForAccessChange(
    tx: Tx,
    m: Membership,
    actor: Actor,
    id: string,
  ): Promise<Target> {
    const row = await this.find(tx, m, id);
    if (row.userId === m.userId)
      fail(
        'SELF_ACCESS_CHANGE',
        'Another administrator must change your roles and permissions.',
        409,
      );
    if (row.isOwner && !actor.isOwner)
      throw new ForbiddenException('Only an owner can change an owner.');
    return row;
  }

  private async assertAnotherOwner(tx: Tx, m: Membership, id: string) {
    const others = await tx.membership.count({
      where: {
        companyId: m.companyId,
        id: { not: id },
        active: true,
        isOwner: true,
        user: { active: true },
      },
    });
    if (!others) fail('LAST_OWNER', 'Keep at least one active owner.', 409);
  }

  /**
   * Validates and replaces role assignments. Only new or changed assignments
   * are checked against what the actor may grant, so an unchanged role the
   * actor could not grant can stay.
   */
  private async writeRoles(
    tx: Tx,
    m: Membership,
    actor: Actor,
    membershipId: string,
    current: Target['roleAssignments'],
    next: RoleAssignmentDto[],
  ) {
    const roleIds = next.map((a) => a.roleId);
    if (new Set(roleIds).size !== roleIds.length)
      fail('DUPLICATE_ROLE', 'A role is listed more than once.');
    const roles = await tx.role.findMany({
      where: { companyId: m.companyId, id: { in: roleIds } },
      select: {
        id: true,
        active: true,
        permissions: { select: { permission: true, scope: true } },
      },
    });
    if (roles.length !== roleIds.length)
      fail('INVALID_ROLE', 'A selected role was not found.');
    const byId = new Map(roles.map((role) => [role.id, role]));
    const changed = next.filter(
      (a) =>
        !current.some(
          (c) =>
            c.role.id === a.roleId &&
            sameCoverage(
              {
                locationIds: c.locations.map((l) => l.locationId),
                departmentIds: c.departments.map((dep) => dep.departmentId),
              },
              a,
            ),
        ),
    );
    for (const assignment of changed) {
      const role = byId.get(assignment.roleId)!;
      if (!role.active)
        fail('ROLE_INACTIVE', 'An inactive role cannot be assigned.');
      assertGrantable(actor, role.permissions);
    }
    await assertCoverageExists(tx, m.companyId, changed);
    await replaceRoleAssignments(tx, m.companyId, membershipId, m.userId, next);
  }

  /** Validates and replaces extra permissions; only new or changed grants are checked. */
  private async writePermissions(
    tx: Tx,
    m: Membership,
    actor: Actor,
    membershipId: string,
    current: {
      permission: string;
      scope: string;
      locationIds: string[];
      departmentIds: string[];
    }[],
    next: MemberGrant[],
  ) {
    const keys = next.map((g) => g.permission);
    if (new Set(keys).size !== keys.length)
      fail('DUPLICATE_PERMISSION', 'A permission is listed more than once.');
    const changed = next.filter(
      (g) =>
        !current.some(
          (c) =>
            c.permission === g.permission &&
            c.scope === g.scope &&
            sameCoverage(c, g),
        ),
    );
    assertGrantable(actor, changed);
    await assertCoverageExists(tx, m.companyId, changed);
    await replaceExtraPermissions(
      tx,
      m.companyId,
      membershipId,
      m.userId,
      next,
    );
  }
}
