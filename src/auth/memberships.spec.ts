import { NotFoundException } from '@nestjs/common';
import { Membership, PermissionScope } from '@prisma/client';
import { MembershipsService } from './memberships.service';
import { Actor, Grant } from './access';
import { catalogEntry, PermissionKey } from './permissions';

const me = { userId: 'me', companyId: 'company' } as Membership;

const grant = (
  permission: PermissionKey,
  scope: PermissionScope = 'COMPANY',
): Grant => ({ permission, scope, locationIds: [], departmentIds: [] });

const ownerActor: Actor = {
  membershipId: 'mine',
  companyId: 'company',
  userId: 'me',
  employeeId: null,
  isOwner: true,
  grants: [],
};

/** A user manager who can also hand out claim and leave approval. */
const hrActor: Actor = {
  ...ownerActor,
  isOwner: false,
  grants: [
    grant('user.manage'),
    grant('claim.approve'),
    grant('leave.approve'),
    grant('leave.apply', 'OWN'),
  ],
};

/** A member row as membershipSelection returns it. */
function target(
  overrides: Partial<{
    userId: string;
    isOwner: boolean;
    active: boolean;
    roleAssignments: unknown[];
    extraPermissions: unknown[];
  }> = {},
) {
  return {
    id: 'member',
    companyId: 'company',
    userId: 'other',
    employeeId: null,
    employee: null,
    active: true,
    user: { email: 'other@example.com', fullName: 'Other' },
    isOwner: false,
    roleAssignments: [],
    extraPermissions: [],
    ...overrides,
  };
}

function database() {
  const db: any = {
    membership: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      findUniqueOrThrow: jest.fn(),
      count: jest.fn(),
      update: jest.fn(),
    },
    user: { update: jest.fn() },
    role: { findMany: jest.fn() },
    membershipRole: { deleteMany: jest.fn(), create: jest.fn() },
    membershipPermission: { deleteMany: jest.fn(), create: jest.fn() },
    workLocation: { count: jest.fn() },
    department: { count: jest.fn() },
    auditEvent: { create: jest.fn() },
  };
  db.$transaction = jest.fn((fn) => fn(db));
  return db;
}

const role = (id: string, permissions: Grant[], active = true) => ({
  id,
  active,
  permissions: permissions.map(({ permission, scope }) => ({
    permission,
    scope,
  })),
});

describe('member access administration', () => {
  describe('deactivate toggle', () => {
    it('switches an active user to inactive and back', async () => {
      const db = database();
      db.membership.findFirst.mockResolvedValue(target({ active: true }));
      await new MembershipsService(db).toggleActive(me, ownerActor, 'member');
      expect(db.membership.update).toHaveBeenCalledWith({
        where: { id: 'member' },
        data: { active: false },
      });

      db.membership.update.mockClear();
      db.membership.findFirst.mockResolvedValue(target({ active: false }));
      await new MembershipsService(db).toggleActive(me, ownerActor, 'member');
      expect(db.membership.update).toHaveBeenCalledWith({
        where: { id: 'member' },
        data: { active: true },
      });
    });

    it('keeps the update rules: no self, no last owner', async () => {
      const db = database();
      db.membership.findFirst.mockResolvedValue(target({ userId: 'me' }));
      await expect(
        new MembershipsService(db).toggleActive(me, ownerActor, 'member'),
      ).rejects.toMatchObject({ response: { code: 'SELF_ACCESS_REMOVAL' } });

      db.membership.findFirst.mockResolvedValue(target({ isOwner: true }));
      db.membership.count.mockResolvedValue(0);
      await expect(
        new MembershipsService(db).toggleActive(me, ownerActor, 'member'),
      ).rejects.toMatchObject({ response: { code: 'LAST_OWNER' } });
      expect(db.membership.update).not.toHaveBeenCalled();
    });
  });

  describe('search', () => {
    const run = async (search: string) => {
      const db = database();
      db.membership.findMany = jest.fn().mockResolvedValue([]);
      db.membership.count.mockResolvedValue(0);
      db.$transaction = jest.fn((input: any) =>
        Array.isArray(input) ? Promise.all(input) : input(db),
      );
      await new MembershipsService(db).list(me, {
        page: 1,
        pageSize: 20,
        search,
      } as never);
      return db.membership.findMany.mock.calls[0][0].where.OR;
    };

    it('matches name or email for ordinary text, never an id', async () => {
      const or = await run('ali');
      expect(or).toHaveLength(2);
      expect(JSON.stringify(or)).not.toContain('"id"');
      expect(JSON.stringify(or)).not.toContain('userId');
    });

    it('matches the user id when the search is a UUID', async () => {
      const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
      expect(await run(id)).toContainEqual({ userId: id });
    });
  });

  describe('user ids', () => {
    it('finds the membership behind a user id in this company only', async () => {
      const db = database();
      db.membership.findUnique.mockResolvedValue({ id: 'member' });
      await expect(new MembershipsService(db).idFor(me, 'other')).resolves.toBe(
        'member',
      );
      expect(db.membership.findUnique).toHaveBeenCalledWith({
        where: { companyId_userId: { companyId: 'company', userId: 'other' } },
        select: { id: true },
      });
    });

    it('returns 404 for a user outside the company', async () => {
      const db = database();
      db.membership.findUnique.mockResolvedValue(null);
      await expect(
        new MembershipsService(db).idFor(me, 'stranger'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('shows permissions in the GET /permissions shape', async () => {
      const db = database();
      db.membership.findFirst.mockResolvedValue(
        target({
          extraPermissions: [
            {
              permission: 'claim.approve',
              scope: 'ASSIGNED',
              locations: [{ locationId: 'a' }],
              departments: [],
            },
          ],
        }),
      );
      const { data } = await new MembershipsService(db).get(me, 'member');
      const expected = {
        ...catalogEntry('claim.approve'),
        scope: 'ASSIGNED',
        locationIds: ['a'],
        departmentIds: [],
      };
      expect(data.extraPermissions).toEqual([expected]);
      expect(data.permissions).toEqual([expected]);
    });

    it('shows the user id as id and hides the membership id', async () => {
      const db = database();
      db.membership.findFirst.mockResolvedValue(target());
      const result = await new MembershipsService(db).get(me, 'member');
      expect(result.data).toMatchObject({ id: 'other' });
      expect(JSON.stringify(result.data)).not.toContain('"member"');
      expect(result.data).not.toHaveProperty('userId');
    });
  });

  describe('update', () => {
    it('prevents deactivating yourself', async () => {
      const db = database();
      db.membership.findFirst.mockResolvedValue(target({ userId: 'me' }));
      await expect(
        new MembershipsService(db).update(me, ownerActor, 'member', {
          active: false,
        }),
      ).rejects.toMatchObject({ response: { code: 'SELF_ACCESS_REMOVAL' } });
      expect(db.membership.update).not.toHaveBeenCalled();
    });

    it('keeps the last active owner', async () => {
      const db = database();
      db.membership.findFirst.mockResolvedValue(target({ isOwner: true }));
      db.membership.count.mockResolvedValue(0);
      await expect(
        new MembershipsService(db).update(me, ownerActor, 'member', {
          active: false,
        }),
      ).rejects.toMatchObject({ response: { code: 'LAST_OWNER' } });
    });

    it('lets only an owner change an owner', async () => {
      const db = database();
      db.membership.findFirst.mockResolvedValue(target({ isOwner: true }));
      await expect(
        new MembershipsService(db).update(me, hrActor, 'member', {
          fullName: 'X',
        }),
      ).rejects.toMatchObject({ status: 403 });
    });

    it('rejects a foreign company membership', async () => {
      const db = database();
      db.membership.findFirst.mockResolvedValue(null);
      await expect(
        new MembershipsService(db).update(me, ownerActor, 'foreign', {
          active: true,
        }),
      ).rejects.toMatchObject({ status: 404 });
      expect(db.membership.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'foreign', companyId: 'company' },
        }),
      );
    });

    it('deactivates and records an audit event', async () => {
      const db = database();
      db.membership.findFirst.mockResolvedValue(target());
      await new MembershipsService(db).update(me, ownerActor, 'member', {
        active: false,
      });
      expect(db.membership.update).toHaveBeenCalledWith({
        where: { id: 'member' },
        data: { active: false },
      });
      expect(db.auditEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          action: 'MEMBERSHIP_UPDATED',
          resourceId: 'member',
        }),
      });
    });
  });

  describe('roles', () => {
    it('prevents changing your own roles', async () => {
      const db = database();
      db.membership.findFirst.mockResolvedValue(target({ userId: 'me' }));
      await expect(
        new MembershipsService(db).setRoles(me, ownerActor, 'member', {
          roles: [],
        }),
      ).rejects.toMatchObject({ response: { code: 'SELF_ACCESS_CHANGE' } });
    });

    it('lets a non-owner assign a role they could grant', async () => {
      const db = database();
      db.membership.findFirst.mockResolvedValue(target());
      db.role.findMany.mockResolvedValue([
        role('approver', [grant('claim.approve', 'DIRECT_REPORTS')]),
      ]);
      await new MembershipsService(db).setRoles(me, hrActor, 'member', {
        roles: [{ roleId: 'approver' }],
      });
      expect(db.membershipRole.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          membershipId: 'member',
          roleId: 'approver',
        }),
      });
    });

    it('refuses a role with permissions the non-owner does not hold', async () => {
      const db = database();
      db.membership.findFirst.mockResolvedValue(target());
      db.role.findMany.mockResolvedValue([
        role('admin', [grant('role.manage')]),
      ]);
      await expect(
        new MembershipsService(db).setRoles(me, hrActor, 'member', {
          roles: [{ roleId: 'admin' }],
        }),
      ).rejects.toMatchObject({
        response: { code: 'PERMISSION_NOT_GRANTABLE' },
      });
      expect(db.membershipRole.deleteMany).not.toHaveBeenCalled();
    });

    it('keeps an unchanged role the non-owner could not grant', async () => {
      const db = database();
      db.membership.findFirst.mockResolvedValue(
        target({
          roleAssignments: [
            {
              id: 'a',
              role: { id: 'admin', active: true, permissions: [] },
              locations: [],
              departments: [],
            },
          ],
        }),
      );
      db.role.findMany.mockResolvedValue([
        role('admin', [grant('role.manage')]),
        role('approver', [grant('claim.approve')]),
      ]);
      await new MembershipsService(db).setRoles(me, hrActor, 'member', {
        roles: [{ roleId: 'admin' }, { roleId: 'approver' }],
      });
      expect(db.membershipRole.create).toHaveBeenCalledTimes(2);
    });

    it('refuses inactive, unknown or repeated roles', async () => {
      const db = database();
      db.membership.findFirst.mockResolvedValue(target());
      db.role.findMany.mockResolvedValue([role('old', [], false)]);
      const service = new MembershipsService(db);
      await expect(
        service.setRoles(me, ownerActor, 'member', {
          roles: [{ roleId: 'old' }],
        }),
      ).rejects.toMatchObject({ response: { code: 'ROLE_INACTIVE' } });
      db.role.findMany.mockResolvedValue([]);
      await expect(
        service.setRoles(me, ownerActor, 'member', {
          roles: [{ roleId: 'gone' }],
        }),
      ).rejects.toMatchObject({ response: { code: 'INVALID_ROLE' } });
      await expect(
        service.setRoles(me, ownerActor, 'member', {
          roles: [{ roleId: 'x' }, { roleId: 'x' }],
        }),
      ).rejects.toMatchObject({ response: { code: 'DUPLICATE_ROLE' } });
    });

    it('limits an assignment to selected branches of the company', async () => {
      const db = database();
      db.membership.findFirst.mockResolvedValue(target());
      db.role.findMany.mockResolvedValue([
        role('branch-hr', [grant('claim.approve', 'ASSIGNED')]),
      ]);
      db.workLocation.count.mockResolvedValue(2);
      await new MembershipsService(db).setRoles(me, ownerActor, 'member', {
        roles: [{ roleId: 'branch-hr', locationIds: ['b', 'a'] }],
      });
      expect(db.workLocation.count).toHaveBeenCalledWith({
        where: { companyId: 'company', id: { in: ['b', 'a'] } },
      });
      expect(db.membershipRole.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          locations: {
            createMany: {
              data: [
                { companyId: 'company', locationId: 'a' },
                { companyId: 'company', locationId: 'b' },
              ],
            },
          },
        }),
      });
      db.workLocation.count.mockResolvedValue(1);
      db.membershipRole.create.mockClear();
      await expect(
        new MembershipsService(db).setRoles(me, ownerActor, 'member', {
          roles: [{ roleId: 'branch-hr', locationIds: ['a', 'foreign'] }],
        }),
      ).rejects.toMatchObject({ response: { code: 'INVALID_LOCATION' } });
    });
  });

  describe('extra permissions', () => {
    it('adds a permission the non-owner holds company-wide', async () => {
      const db = database();
      db.membership.findFirst.mockResolvedValue(target());
      await new MembershipsService(db).setPermissions(me, hrActor, 'member', {
        permissions: [{ key: 'leave.approve', scope: 'HEADED_DEPARTMENTS' }],
      });
      expect(db.membershipPermission.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          permission: 'leave.approve',
          scope: 'HEADED_DEPARTMENTS',
        }),
      });
    });

    it('defaults an extra permission to ASSIGNED so branches can be picked', async () => {
      const db = database();
      db.membership.findFirst.mockResolvedValue(target());
      db.workLocation.count.mockResolvedValue(1);
      await new MembershipsService(db).setPermissions(
        me,
        ownerActor,
        'member',
        { permissions: [{ key: 'claim.approve', locationIds: ['a'] }] },
      );
      expect(db.membershipPermission.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          permission: 'claim.approve',
          scope: 'ASSIGNED',
        }),
      });
    });

    it('refuses a scope the permission does not allow', async () => {
      const db = database();
      db.membership.findFirst.mockResolvedValue(target());
      await expect(
        new MembershipsService(db).setPermissions(me, ownerActor, 'member', {
          permissions: [{ key: 'payroll.run.pay', scope: 'OWN' }],
        }),
      ).rejects.toMatchObject({ response: { code: 'INVALID_SCOPE' } });
    });

    it('refuses branches on a scope other than ASSIGNED', async () => {
      const db = database();
      db.membership.findFirst.mockResolvedValue(target());
      db.workLocation.count.mockResolvedValue(1);
      await expect(
        new MembershipsService(db).setPermissions(me, ownerActor, 'member', {
          permissions: [
            {
              key: 'claim.approve',
              scope: 'COMPANY',
              locationIds: ['a'],
            },
          ],
        }),
      ).rejects.toMatchObject({ response: { code: 'COVERAGE_NOT_ALLOWED' } });
    });

    it('refuses a permission the non-owner lacks', async () => {
      const db = database();
      db.membership.findFirst.mockResolvedValue(target());
      await expect(
        new MembershipsService(db).setPermissions(me, hrActor, 'member', {
          permissions: [{ key: 'payroll.run.pay', scope: 'COMPANY' }],
        }),
      ).rejects.toMatchObject({
        response: { code: 'PERMISSION_NOT_GRANTABLE' },
      });
    });
  });

  describe('one-call update', () => {
    it('saves name, roles and extra permissions together', async () => {
      const db = database();
      db.membership.findFirst.mockResolvedValue(target());
      db.role.findMany.mockResolvedValue([
        role('approver', [grant('claim.approve', 'DIRECT_REPORTS')]),
      ]);
      await new MembershipsService(db).update(me, hrActor, 'member', {
        fullName: 'Mei',
        roles: [{ roleId: 'approver' }],
        permissions: [{ key: 'leave.approve' }],
      });
      expect(db.user.update).toHaveBeenCalledWith({
        where: { id: 'other' },
        data: { fullName: 'Mei' },
      });
      expect(db.membershipRole.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ roleId: 'approver' }),
      });
      expect(db.membershipPermission.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          permission: 'leave.approve',
          scope: 'ASSIGNED',
        }),
      });
    });

    it('keeps roles and permissions when an update leaves them out', async () => {
      const db = database();
      db.membership.findFirst.mockResolvedValue(target());
      await new MembershipsService(db).update(me, hrActor, 'member', {
        fullName: 'Mei',
      });
      expect(db.membershipRole.deleteMany).not.toHaveBeenCalled();
      expect(db.membershipPermission.deleteMany).not.toHaveBeenCalled();
    });

    it('refuses the whole update when a permission cannot be granted', async () => {
      const db = database();
      db.membership.findFirst.mockResolvedValue(target());
      await expect(
        new MembershipsService(db).update(me, hrActor, 'member', {
          fullName: 'Mei',
          permissions: [{ key: 'payroll.run.pay' }],
        }),
      ).rejects.toMatchObject({
        response: { code: 'PERMISSION_NOT_GRANTABLE' },
      });
      expect(db.membershipPermission.create).not.toHaveBeenCalled();
    });

    it('refuses changing your own roles through the update', async () => {
      const db = database();
      db.membership.findFirst.mockResolvedValue(target({ userId: 'me' }));
      await expect(
        new MembershipsService(db).update(me, ownerActor, 'member', {
          roles: [],
        }),
      ).rejects.toMatchObject({ response: { code: 'SELF_ACCESS_CHANGE' } });
      // Your own name is still yours to change.
      await new MembershipsService(db).update(me, ownerActor, 'member', {
        fullName: 'Me',
      });
      expect(db.user.update).toHaveBeenCalled();
    });

    it('saves only roleId and branches from a role entry sent back unchanged', async () => {
      const db = database();
      db.membership.findFirst.mockResolvedValue(target());
      db.role.findMany.mockResolvedValue([
        role('approver', [grant('claim.approve', 'DIRECT_REPORTS')]),
      ]);
      await new MembershipsService(db).setRoles(me, hrActor, 'member', {
        roles: [
          {
            assignmentId: 'assignment',
            roleId: 'approver',
            key: 'approver',
            name: 'Approver',
            active: true,
            locationIds: [],
            departmentIds: [],
          },
        ],
      });
      const data = db.membershipRole.create.mock.calls[0][0].data;
      expect(data.roleId).toBe('approver');
      expect(data).not.toHaveProperty('assignmentId');
      expect(data).not.toHaveProperty('name');
    });
  });

  describe('owner', () => {
    it('lets only owners change owners', async () => {
      const db = database();
      await expect(
        new MembershipsService(db).setOwner(me, hrActor, 'member', {
          isOwner: true,
        }),
      ).rejects.toMatchObject({ status: 403 });
    });

    it('grants owner and keeps the legacy role column in step', async () => {
      const db = database();
      db.membership.findFirst.mockResolvedValue(target());
      await new MembershipsService(db).setOwner(me, ownerActor, 'member', {
        isOwner: true,
      });
      expect(db.membership.update).toHaveBeenCalledWith({
        where: { id: 'member' },
        data: { isOwner: true },
      });
    });

    it('prevents removing your own owner access', async () => {
      const db = database();
      db.membership.findFirst.mockResolvedValue(
        target({ userId: 'me', isOwner: true }),
      );
      await expect(
        new MembershipsService(db).setOwner(me, ownerActor, 'member', {
          isOwner: false,
        }),
      ).rejects.toMatchObject({ response: { code: 'SELF_ACCESS_REMOVAL' } });
    });

    it('keeps the last active owner', async () => {
      const db = database();
      db.membership.findFirst.mockResolvedValue(target({ isOwner: true }));
      db.membership.count.mockResolvedValue(0);
      await expect(
        new MembershipsService(db).setOwner(me, ownerActor, 'member', {
          isOwner: false,
        }),
      ).rejects.toMatchObject({ response: { code: 'LAST_OWNER' } });
    });
  });
});
