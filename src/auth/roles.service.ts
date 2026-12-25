import { Injectable, NotFoundException } from '@nestjs/common';
import { Membership, PermissionScope, Prisma } from '@prisma/client';
import { Database } from '../database.module';
import { audit, fail } from '../common/domain';
import { paginated } from '../common/page.dto';
import { Actor } from './access';
import { assertGrantable } from './grants';
import { catalogEntry, isPermissionKey, PERMISSION_KEYS } from './permissions';
import { toGrant } from './access.dto';
import {
  ACTIVE_STATUS_VALUES,
  makeStatusCounts,
} from '../common/status-summary';
import {
  CreateRoleDto,
  RolePermissionsDto,
  RoleQueryDto,
  UpdateRoleDto,
} from './roles.dto';

const roleSelect = {
  id: true,
  key: true,
  name: true,
  description: true,
  defaultForNewUsers: true,
  active: true,
  createdAt: true,
  updatedAt: true,
  permissions: {
    select: { permission: true, scope: true },
    orderBy: { permission: 'asc' },
  },
  _count: { select: { assignments: true } },
} satisfies Prisma.RoleSelect;

type RoleRow = Prisma.RoleGetPayload<{ select: typeof roleSelect }>;

const view = ({ _count, permissions, ...role }: RoleRow) => ({
  ...role,
  // Same fields as `GET /permissions`, plus the scope the role grants.
  permissions: permissions.flatMap(({ permission, scope }) =>
    isPermissionKey(permission) ? [{ ...catalogEntry(permission), scope }] : [],
  ),
  memberCount: _count.assignments,
});

/** Lowercase underscore key from a role name. */
export function roleKey(name: string) {
  const key = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 50);
  return /^[a-z]/.test(key) ? key : `role_${key}`.slice(0, 50);
}

const grantKey = (grant: { permission: string; scope: PermissionScope }) =>
  `${grant.permission}@${grant.scope}`;

/**
 * Company-defined roles. A role is a set of permissions, each with a scope.
 * Members get roles through `PUT /users/:userId/roles`.
 */
@Injectable()
export class RolesService {
  constructor(private db: Database) {}

  /** The fixed permission catalog, for building a role editor. */
  catalog() {
    return { data: PERMISSION_KEYS.map(catalogEntry) };
  }

  async list(m: Membership, q: RoleQueryDto) {
    const search = q.search?.trim();
    const baseWhere: Prisma.RoleWhereInput = {
      companyId: m.companyId,
      ...(search
        ? {
            OR: [
              { name: { contains: search, mode: 'insensitive' } },
              { key: { contains: search.toLowerCase() } },
            ],
          }
        : {}),
    };
    const where: Prisma.RoleWhereInput = {
      ...baseWhere,
      ...(q.active !== undefined ? { active: q.active } : {}),
    };
    const [rows, total] = await this.db.$transaction([
      this.db.role.findMany({
        where,
        select: roleSelect,
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
      this.db.role.count({ where }),
    ]);
    const statusCountValues = await Promise.all(
      ACTIVE_STATUS_VALUES.map((status) =>
        this.db.role.count({
          where: { ...baseWhere, active: status === 'ACTIVE' },
        }),
      ),
    );
    return paginated(rows.map(view), total, q, {
      summary: {
        statusCounts: makeStatusCounts(ACTIVE_STATUS_VALUES, statusCountValues),
      },
    });
  }

  async get(m: Membership, id: string) {
    const row = await this.db.role.findFirst({
      where: { id, companyId: m.companyId },
      select: roleSelect,
    });
    if (!row) throw new NotFoundException();
    return { data: view(row) };
  }

  async create(m: Membership, actor: Actor, d: CreateRoleDto) {
    const permissions = this.uniquePermissions(d.permissions.map(toGrant));
    assertGrantable(actor, permissions);
    const key = d.key ?? roleKey(d.name);
    return this.db.$transaction(async (tx) => {
      if (
        await tx.role.findUnique({
          where: { companyId_key: { companyId: m.companyId, key } },
          select: { id: true },
        })
      )
        fail('ROLE_KEY_EXISTS', `A role with key ${key} already exists.`, 409);
      const row = await tx.role.create({
        data: {
          companyId: m.companyId,
          key,
          name: d.name,
          description: d.description ?? null,
          defaultForNewUsers: d.defaultForNewUsers ?? false,
          permissions: { createMany: { data: permissions } },
        },
        select: roleSelect,
      });
      await audit(tx, m, 'ROLE_CREATED', row.id, {
        key,
        permissions: permissions.map(grantKey),
      });
      return { data: view(row) };
    });
  }

  /**
   * Updates the role's details and, when `permissions` is sent, replaces its
   * permission list in the same transaction, so a refused permission leaves
   * the whole role unchanged.
   */
  async update(m: Membership, actor: Actor, id: string, d: UpdateRoleDto) {
    const permissions = d.permissions
      ? this.uniquePermissions(d.permissions.map(toGrant))
      : undefined;
    return this.db.$transaction(
      async (tx) => {
        const current = await this.find(tx, m, id);
        const before = new Set(current.permissions.map(grantKey));
        // Reactivating a role, or giving it to every new login, hands out
        // all its permissions, so the actor must be able to grant them.
        // Otherwise only added or widened permissions are checked, so
        // someone can still remove a permission they do not hold.
        if (
          (d.active && !current.active) ||
          (d.defaultForNewUsers && !current.defaultForNewUsers)
        )
          assertGrantable(actor, permissions ?? current.permissions);
        else if (permissions)
          assertGrantable(
            actor,
            permissions.filter((grant) => !before.has(grantKey(grant))),
          );
        if (permissions) {
          await tx.rolePermission.deleteMany({ where: { roleId: id } });
          await tx.rolePermission.createMany({
            data: permissions.map((grant) => ({ ...grant, roleId: id })),
          });
        }
        const row = await tx.role.update({
          where: { id },
          data: {
            name: d.name,
            description: d.description,
            defaultForNewUsers: d.defaultForNewUsers,
            active: d.active,
            ...(permissions && { updatedAt: new Date() }),
          },
          select: roleSelect,
        });
        await audit(tx, m, 'ROLE_UPDATED', id, {
          changes: Object.keys(d).filter(
            (key) => d[key as keyof UpdateRoleDto] !== undefined,
          ),
          ...(permissions && {
            before: [...before],
            after: permissions.map(grantKey),
          }),
        });
        return { data: view(row) };
      },
      { isolationLevel: 'Serializable' },
    );
  }

  /**
   * Switches the role between active and inactive, like the other modules'
   * deactivate endpoints. An inactive role grants nothing but stays assigned.
   * Reactivating hands its permissions out again, so the actor must be able
   * to grant them.
   */
  async toggleActive(m: Membership, actor: Actor, id: string) {
    return this.db.$transaction(async (tx) => {
      const current = await this.find(tx, m, id);
      const active = !current.active;
      if (active) assertGrantable(actor, current.permissions);
      const row = await tx.role.update({
        where: { id },
        data: { active },
        select: roleSelect,
      });
      await audit(tx, m, active ? 'ROLE_ACTIVATED' : 'ROLE_DEACTIVATED', id);
      return { data: view(row) };
    });
  }

  /**
   * Replaces the role's permissions. Only added or widened grants are checked
   * against what the actor may grant, so someone can still remove a
   * permission they do not hold themselves.
   */
  async setPermissions(
    m: Membership,
    actor: Actor,
    id: string,
    d: RolePermissionsDto,
  ) {
    const permissions = this.uniquePermissions(d.permissions.map(toGrant));
    return this.db.$transaction(
      async (tx) => {
        const current = await this.find(tx, m, id);
        const before = new Set(current.permissions.map(grantKey));
        assertGrantable(
          actor,
          permissions.filter((grant) => !before.has(grantKey(grant))),
        );
        await tx.rolePermission.deleteMany({ where: { roleId: id } });
        await tx.rolePermission.createMany({
          data: permissions.map((grant) => ({ ...grant, roleId: id })),
        });
        const row = await tx.role.update({
          where: { id },
          data: { updatedAt: new Date() },
          select: roleSelect,
        });
        await audit(tx, m, 'ROLE_PERMISSIONS_UPDATED', id, {
          before: [...before],
          after: permissions.map(grantKey),
        });
        return { data: view(row) };
      },
      { isolationLevel: 'Serializable' },
    );
  }

  /** Deletes a role nobody holds. Deactivate a role that is still assigned. */
  async remove(m: Membership, id: string) {
    return this.db.$transaction(
      async (tx) => {
        const role = await this.find(tx, m, id);
        if (role._count.assignments)
          fail(
            'ROLE_IN_USE',
            'Remove this role from its members, or deactivate it instead.',
            409,
          );
        await tx.role.delete({ where: { id } });
        await audit(tx, m, 'ROLE_DELETED', id, { key: role.key });
      },
      { isolationLevel: 'Serializable' },
    );
  }

  private async find(tx: Prisma.TransactionClient, m: Membership, id: string) {
    const role = await tx.role.findFirst({
      where: { id, companyId: m.companyId },
      select: roleSelect,
    });
    if (!role) throw new NotFoundException();
    return role;
  }

  /** One scope per permission in a role. */
  private uniquePermissions(
    grants: readonly { permission: string; scope: PermissionScope }[],
  ) {
    const seen = new Set<string>();
    for (const grant of grants) {
      if (seen.has(grant.permission))
        fail(
          'DUPLICATE_PERMISSION',
          `${grant.permission} is listed more than once.`,
        );
      seen.add(grant.permission);
    }
    return grants.map(({ permission, scope }) => ({ permission, scope }));
  }
}
