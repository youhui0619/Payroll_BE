import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Membership, Prisma } from '@prisma/client';
import { Actor, Grant } from '../auth/access';
import { PermissionKey } from '../auth/permissions';
import { OvertimeService } from './overtime.service';

const grant = (
  permission: PermissionKey,
  scope: Grant['scope'],
  locationIds: string[] = [],
): Grant => ({ permission, scope, locationIds, departmentIds: [] });

const actor = (employeeId: string | null, grants: Grant[]): Actor => ({
  membershipId: `m-${employeeId}`,
  companyId: 'company',
  userId: `u-${employeeId}`,
  employeeId,
  isOwner: false,
  grants,
});

const member = (employeeId: string | null) =>
  ({
    id: `m-${employeeId}`,
    userId: `u-${employeeId}`,
    companyId: 'company',
    employeeId,
    active: true,
  }) as Membership;

const pendingRow = {
  id: 'ot',
  employeeId: 'emp',
  status: 'PENDING',
  requestDate: new Date('2026-10-05'),
  overtimeDate: new Date('2026-10-03'),
  employee: { managerId: 'mgr' },
};

const accessRow = (id: string, employeeId: string, grants: Grant[]) => ({
  id,
  userId: `user-${id}`,
  employeeId,
  isOwner: false,
  roleAssignments: [
    {
      id: `ra-${id}`,
      role: {
        id: `r-${id}`,
        key: id,
        name: id,
        active: true,
        permissions: grants.map(({ permission, scope }) => ({
          permission,
          scope,
        })),
      },
      locations: (grants[0]?.locationIds ?? []).map((locationId) => ({
        locationId,
      })),
      departments: [],
    },
  ],
  extraPermissions: [],
});

function database() {
  const db: any = {
    employee: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'emp',
        joinedDate: new Date('2026-01-01T00:00:00.000Z'),
        departmentId: null,
        managerId: 'mgr',
        locationId: 'branch-a',
        department: null,
      }),
      count: jest.fn().mockResolvedValue(1),
    },
    department: { findMany: jest.fn().mockResolvedValue([]) },
    payrollSettings: {
      findUnique: jest.fn().mockResolvedValue({
        normalWorkingDayMultiplier: new Prisma.Decimal('1.5'),
        normalWorkingDayEarningCode: 'OT',
      }),
    },
    membership: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    overtimeRequest: {
      create: jest.fn(({ data }: any) => ({
        id: 'ot',
        ...data,
        employee: { id: 'emp', managerId: 'mgr' },
        department: null,
        files: [],
      })),
      findUnique: jest.fn().mockResolvedValue(pendingRow),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      update: jest.fn(({ data }: any) => ({
        ...pendingRow,
        ...data,
        department: null,
        files: [],
      })),
    },
    storedFile: { findMany: jest.fn() },
    auditEvent: { create: jest.fn(), findFirst: jest.fn() },
    notification: { create: jest.fn(), upsert: jest.fn() },
    $transaction: jest.fn(),
  };
  db.$transaction.mockImplementation((input: any) =>
    Array.isArray(input) ? Promise.all(input) : input(db),
  );
  return db;
}

const request = {
  requestDate: '2026-10-05',
  overtimeDate: '2026-10-03',
  overtimeType: 'NORMAL_WORKING_DAY',
  startTime: '18:00',
  endTime: '21:00',
  breakDurationMinutes: 0,
  description: 'Month-end',
} as never;

describe('overtime by permission', () => {
  it('notifies everyone whose overtime.approve reaches the employee', async () => {
    const db = database();
    db.membership.findMany.mockResolvedValue([
      accessRow('mgr', 'mgr', [grant('overtime.approve', 'DIRECT_REPORTS')]),
      accessRow('hr-b', 'b', [
        grant('overtime.approve', 'ASSIGNED', ['branch-b']),
      ]),
    ]);
    const self = actor('emp', [grant('overtime.apply', 'OWN')]);
    const result = await new OvertimeService(db).create(
      member('emp'),
      self,
      request,
    );
    expect(result.data.status).toBe('PENDING');
    const recipients = db.notification.upsert.mock.calls.map(
      ([call]: any) => call.create.userId,
    );
    expect(recipients).toEqual(['user-mgr']);
  });

  it('refuses overtime for someone outside overtime.apply_on_behalf', async () => {
    const db = database();
    db.employee.count.mockResolvedValue(0);
    const clerk = actor('clerk', [
      grant('overtime.apply_on_behalf', 'ASSIGNED', ['branch-b']),
    ]);
    await expect(
      new OvertimeService(db).create(member('clerk'), clerk, {
        ...(request as object),
        employeeId: 'emp',
      } as never),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('decides in one step when overtime.approve reaches the employee', async () => {
    const db = database();
    const manager = actor('mgr', [grant('overtime.approve', 'DIRECT_REPORTS')]);
    await new OvertimeService(db).decide(member('mgr'), manager, 'ot', {
      decision: 'APPROVE',
    });
    expect(db.overtimeRequest.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'APPROVED' }),
      }),
    );
  });

  it('refuses a viewer, hides it from outsiders and blocks deciding your own', async () => {
    const db = database();
    const viewer = actor('v', [grant('overtime.view', 'COMPANY')]);
    await expect(
      new OvertimeService(db).decide(member('v'), viewer, 'ot', {
        decision: 'APPROVE',
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    const owner = { ...actor('emp', []), isOwner: true };
    await expect(
      new OvertimeService(db).decide(member('emp'), owner, 'ot', {
        decision: 'APPROVE',
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    db.employee.count.mockResolvedValue(0);
    const outsider = actor('o', [
      grant('overtime.approve', 'ASSIGNED', ['branch-b']),
    ]);
    await expect(
      new OvertimeService(db).decide(member('o'), outsider, 'ot', {
        decision: 'APPROVE',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      new OvertimeService(db).cancel(member('o'), outsider, 'ot'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(db.overtimeRequest.update).not.toHaveBeenCalled();
  });

  it('lists only overtime that overtime.view or overtime.approve reaches', async () => {
    const db = database();
    const hr = actor('hr', [
      grant('overtime.view', 'ASSIGNED', ['branch-a']),
      grant('overtime.approve', 'ASSIGNED', ['branch-a']),
    ]);
    const service = new OvertimeService(db);
    const branchA = {
      is: {
        companyId: 'company',
        OR: [{ AND: [{ locationId: { in: ['branch-a'] } }] }],
      },
    };
    await service.list(
      member('hr'),
      hr,
      { page: 1, pageSize: 20 } as never,
      'all',
    );
    expect(db.overtimeRequest.findMany.mock.calls[0][0].where.AND[0]).toEqual({
      companyId: 'company',
      employee: branchA,
    });
    await service.list(
      member('hr'),
      hr,
      { page: 1, pageSize: 20 } as never,
      'pending',
    );
    expect(db.overtimeRequest.findMany.mock.calls[1][0].where.AND[0]).toEqual({
      companyId: 'company',
      status: 'PENDING',
      employee: branchA,
      NOT: { employeeId: 'hr' },
    });
  });
});
