import { Membership } from '@prisma/client';
import { Actor } from './access';
import { roleKey, RolesService } from './roles.service';
import { allowedScopes, defaultScope, PERMISSION_KEYS } from './permissions';

const me = { userId: 'me', companyId: 'company' } as Membership;

const owner: Actor = {
  membershipId: 'mine',
  companyId: 'company',
  userId: 'me',
  employeeId: null,
  isOwner: true,
  grants: [],
};

const roleManager: Actor = {
  ...owner,
  isOwner: false,
  grants: [
    {
      permission: 'role.manage',
      scope: 'COMPANY',
      locationIds: [],
      departmentIds: [],
    },
    {
      permission: 'claim.approve',
      scope: 'COMPANY',
      locationIds: [],
      departmentIds: [],
    },
  ],
};

const row = (overrides: object = {}) => ({
  id: 'role',
  key: 'role',
  name: 'Role',
  description: null,
  defaultForNewUsers: false,
  active: true,
  createdAt: new Date(),
  updatedAt: new Date(),
  permissions: [],
  _count: { assignments: 0 },
  ...overrides,
});

function database() {
  const db: any = {
    role: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      create: jest.fn().mockResolvedValue(row()),
      update: jest.fn().mockResolvedValue(row()),
      delete: jest.fn(),
    },
    rolePermission: { deleteMany: jest.fn(), createMany: jest.fn() },
    auditEvent: { create: jest.fn() },
  };
  db.$transaction = jest.fn((fn) => fn(db));
  return db;
}

describe('roles administration', () => {
  it('makes a key from the role name', () => {
    expect(roleKey('Branch HR (KL)')).toBe('branch_hr_kl');
    expect(roleKey('2nd Approver')).toBe('role_2nd_approver');
  });

  it('defaults every permission to a scope it allows', () => {
    for (const key of PERMISSION_KEYS)
      expect(allowedScopes(key)).toContain(defaultScope(key));
  });

  it('saves keys without a scope at their default scope', async () => {
    const db = database();
    await new RolesService(db).create(me, owner, {
      name: 'Branch HR',
      permissions: [
        { key: 'leave.approve' },
        { key: 'leave.apply' },
        { key: 'payroll.view' },
        { key: 'claim.view', scope: 'DIRECT_REPORTS' },
      ],
    });
    expect(
      db.role.create.mock.calls[0][0].data.permissions.createMany.data,
    ).toEqual([
      { permission: 'leave.approve', scope: 'ASSIGNED' },
      { permission: 'leave.apply', scope: 'OWN' },
      { permission: 'payroll.view', scope: 'COMPANY' },
      { permission: 'claim.view', scope: 'DIRECT_REPORTS' },
    ]);
  });

  it('shows role permissions like catalog entries, plus scope', async () => {
    const db = database();
    db.role.findFirst.mockResolvedValue(
      row({
        permissions: [{ permission: 'leave.approve', scope: 'ASSIGNED' }],
      }),
    );
    const result = await new RolesService(db).get(me, 'role');
    const entry = new RolesService(db)
      .catalog()
      .data.find((item) => item.key === 'leave.approve');
    expect(result.data.permissions).toEqual([{ ...entry, scope: 'ASSIGNED' }]);
    expect(result.data.permissions[0]).toMatchObject({
      key: 'leave.approve',
      module: 'leave',
      label: 'Approve leave',
      kind: 'employee',
    });
  });

  it('lists every catalog permission with its allowed scopes', () => {
    const catalog = new RolesService(database()).catalog().data;
    expect(catalog.find((p) => p.key === 'claim.approve')?.scopes).toContain(
      'ASSIGNED',
    );
    expect(catalog.find((p) => p.key === 'leave.apply')?.scopes).toEqual([
      'OWN',
    ]);
    expect(catalog.find((p) => p.key === 'payroll.run.pay')?.scopes).toEqual([
      'COMPANY',
    ]);
  });

  it('creates a role with permissions the actor may grant', async () => {
    const db = database();
    await new RolesService(db).create(me, roleManager, {
      name: 'Claim Approver',
      permissions: [{ key: 'claim.approve', scope: 'ASSIGNED' }],
    });
    expect(db.role.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          key: 'claim_approver',
          permissions: {
            createMany: {
              data: [{ permission: 'claim.approve', scope: 'ASSIGNED' }],
            },
          },
        }),
      }),
    );
  });

  it('refuses a role with a permission the actor lacks', async () => {
    const db = database();
    await expect(
      new RolesService(db).create(me, roleManager, {
        name: 'Payroll',
        permissions: [{ key: 'payroll.run.pay', scope: 'COMPANY' }],
      }),
    ).rejects.toMatchObject({ response: { code: 'PERMISSION_NOT_GRANTABLE' } });
    expect(db.role.create).not.toHaveBeenCalled();
  });

  it('refuses a repeated permission and a taken key', async () => {
    const db = database();
    const service = new RolesService(db);
    await expect(
      service.create(me, owner, {
        name: 'X',
        permissions: [
          { key: 'claim.view', scope: 'OWN' },
          { key: 'claim.view', scope: 'COMPANY' },
        ],
      }),
    ).rejects.toMatchObject({ response: { code: 'DUPLICATE_PERMISSION' } });
    db.role.findUnique.mockResolvedValue({ id: 'taken' });
    await expect(
      service.create(me, owner, { name: 'HR', permissions: [] }),
    ).rejects.toMatchObject({ response: { code: 'ROLE_KEY_EXISTS' } });
  });

  it('lets a manager remove a permission they do not hold', async () => {
    const db = database();
    db.role.findFirst.mockResolvedValue(
      row({
        permissions: [
          { permission: 'payroll.run.pay', scope: 'COMPANY' },
          { permission: 'claim.approve', scope: 'COMPANY' },
        ],
      }),
    );
    await new RolesService(db).setPermissions(me, roleManager, 'role', {
      permissions: [{ key: 'claim.approve', scope: 'COMPANY' }],
    });
    expect(db.rolePermission.createMany).toHaveBeenCalledWith({
      data: [{ permission: 'claim.approve', scope: 'COMPANY', roleId: 'role' }],
    });
  });

  it('checks the permissions when reactivating or defaulting a role', async () => {
    const db = database();
    db.role.findFirst.mockResolvedValue(
      row({
        active: false,
        permissions: [{ permission: 'payroll.run.pay', scope: 'COMPANY' }],
      }),
    );
    const service = new RolesService(db);
    await expect(
      service.update(me, roleManager, 'role', { active: true }),
    ).rejects.toMatchObject({ response: { code: 'PERMISSION_NOT_GRANTABLE' } });
    await expect(
      service.update(me, roleManager, 'role', { defaultForNewUsers: true }),
    ).rejects.toMatchObject({ response: { code: 'PERMISSION_NOT_GRANTABLE' } });
    await service.update(me, roleManager, 'role', { name: 'Renamed' });
    expect(db.role.update).toHaveBeenCalledTimes(1);
  });

  it('replaces permissions when an update sends them', async () => {
    const db = database();
    db.role.findFirst.mockResolvedValue(
      row({
        permissions: [{ permission: 'payroll.run.pay', scope: 'COMPANY' }],
      }),
    );
    await new RolesService(db).update(me, roleManager, 'role', {
      name: 'Approvers',
      permissions: [{ key: 'claim.approve' }],
    });
    expect(db.rolePermission.deleteMany).toHaveBeenCalledWith({
      where: { roleId: 'role' },
    });
    expect(db.rolePermission.createMany).toHaveBeenCalledWith({
      data: [
        { permission: 'claim.approve', scope: 'ASSIGNED', roleId: 'role' },
      ],
    });
    expect(db.role.update.mock.calls[0][0].data.name).toBe('Approvers');
    expect(db.auditEvent.create.mock.calls[0][0].data.metadata).toMatchObject({
      before: ['payroll.run.pay@COMPANY'],
      after: ['claim.approve@ASSIGNED'],
    });
  });

  it('keeps permissions when an update leaves them out', async () => {
    const db = database();
    db.role.findFirst.mockResolvedValue(row());
    await new RolesService(db).update(me, roleManager, 'role', {
      name: 'Renamed',
    });
    expect(db.rolePermission.deleteMany).not.toHaveBeenCalled();
    expect(db.rolePermission.createMany).not.toHaveBeenCalled();
  });

  it('refuses the whole update when a sent permission cannot be granted', async () => {
    const db = database();
    db.role.findFirst.mockResolvedValue(row());
    await expect(
      new RolesService(db).update(me, roleManager, 'role', {
        name: 'Renamed',
        permissions: [{ key: 'payroll.run.pay' }],
      }),
    ).rejects.toMatchObject({ response: { code: 'PERMISSION_NOT_GRANTABLE' } });
    expect(db.rolePermission.createMany).not.toHaveBeenCalled();
    expect(db.role.update).not.toHaveBeenCalled();
  });

  it('checks the new list when an update also reactivates the role', async () => {
    const db = database();
    db.role.findFirst.mockResolvedValue(
      row({
        active: false,
        permissions: [{ permission: 'payroll.run.pay', scope: 'COMPANY' }],
      }),
    );
    // Dropping the ungrantable permission while reactivating is allowed.
    await new RolesService(db).update(me, roleManager, 'role', {
      active: true,
      permissions: [{ key: 'claim.approve', scope: 'COMPANY' }],
    });
    expect(db.role.update).toHaveBeenCalledTimes(1);
  });

  it('switches a role between active and inactive', async () => {
    const db = database();
    db.role.findFirst.mockResolvedValue(row({ active: true }));
    db.role.update.mockResolvedValue(row({ active: false }));
    const off = await new RolesService(db).toggleActive(me, owner, 'role');
    expect(db.role.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'role' },
        data: { active: false },
      }),
    );
    expect(off.data.active).toBe(false);
    expect(db.auditEvent.create.mock.calls[0][0].data.action).toBe(
      'ROLE_DEACTIVATED',
    );

    db.role.findFirst.mockResolvedValue(row({ active: false }));
    db.role.update.mockResolvedValue(row({ active: true }));
    await new RolesService(db).toggleActive(me, owner, 'role');
    expect(db.role.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: { active: true } }),
    );
  });

  it('checks the permissions when the toggle reactivates a role', async () => {
    const db = database();
    db.role.findFirst.mockResolvedValue(
      row({
        active: false,
        permissions: [{ permission: 'payroll.run.pay', scope: 'COMPANY' }],
      }),
    );
    await expect(
      new RolesService(db).toggleActive(me, roleManager, 'role'),
    ).rejects.toMatchObject({ response: { code: 'PERMISSION_NOT_GRANTABLE' } });
    expect(db.role.update).not.toHaveBeenCalled();
  });

  it('counts active and inactive roles ignoring the active filter', async () => {
    const db = database();
    db.role.findMany = jest.fn().mockResolvedValue([]);
    db.role.count = jest.fn(async ({ where }: any) =>
      where.active === true ? 3 : where.active === false ? 1 : 0,
    );
    db.$transaction = jest.fn((input: any) =>
      Array.isArray(input) ? Promise.all(input) : input(db),
    );
    const result = await new RolesService(db).list(me, {
      page: 1,
      pageSize: 20,
      active: true,
    } as never);
    expect(result.meta.total).toBe(3);
    expect(result.meta.summary?.statusCounts).toEqual({
      ACTIVE: 3,
      INACTIVE: 1,
      ALL: 4,
    });
  });

  it('refuses to delete a role that is still assigned', async () => {
    const db = database();
    db.role.findFirst.mockResolvedValue(row({ _count: { assignments: 2 } }));
    await expect(new RolesService(db).remove(me, 'role')).rejects.toMatchObject(
      { response: { code: 'ROLE_IN_USE' } },
    );
    expect(db.role.delete).not.toHaveBeenCalled();
  });
});
