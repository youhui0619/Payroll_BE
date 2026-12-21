import { Membership } from '@prisma/client';
import { Actor } from './access';
import { roleKey, RolesService } from './roles.service';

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
      permissions: [{ permission: 'claim.approve', scope: 'ASSIGNED' }],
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
        permissions: [{ permission: 'payroll.run.pay', scope: 'COMPANY' }],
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
          { permission: 'claim.view', scope: 'OWN' },
          { permission: 'claim.view', scope: 'COMPANY' },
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
      permissions: [{ permission: 'claim.approve', scope: 'COMPANY' }],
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

  it('refuses to delete a role that is still assigned', async () => {
    const db = database();
    db.role.findFirst.mockResolvedValue(row({ _count: { assignments: 2 } }));
    await expect(new RolesService(db).remove(me, 'role')).rejects.toMatchObject(
      { response: { code: 'ROLE_IN_USE' } },
    );
    expect(db.role.delete).not.toHaveBeenCalled();
  });
});
