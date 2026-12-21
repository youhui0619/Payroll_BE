import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Membership, RequestStatus } from '@prisma/client';
import { Actor, Grant } from '../auth/access';
import { AccessService } from '../auth/access.service';
import { PermissionKey } from '../auth/permissions';
import { AttendanceAdjustmentsService } from './attendance-adjustments.service';
import { AttendanceController } from './attendance.controller';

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

const branchA = {
  is: {
    companyId: 'company',
    OR: [{ AND: [{ locationId: { in: ['branch-a'] } }] }],
  },
};

const pendingRow = {
  id: 'adj',
  companyId: 'company',
  employeeId: 'emp',
  status: RequestStatus.PENDING,
  date: new Date('2026-11-24T00:00:00.000Z'),
  employee: { id: 'emp', managerId: 'mgr' },
};

function database() {
  const db: any = {
    employee: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'emp',
        active: true,
        managerId: 'mgr',
        departmentId: null,
        locationId: 'branch-a',
      }),
      count: jest.fn().mockResolvedValue(1),
    },
    department: { findMany: jest.fn().mockResolvedValue([]) },
    payrollRun: { findFirst: jest.fn().mockResolvedValue(null) },
    attendanceAdjustment: {
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(pendingRow),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn(({ data }: any) => ({ id: 'adj', ...data })),
      update: jest.fn(),
    },
    attendanceAdjustmentEvent: { create: jest.fn() },
    attendanceSession: { findFirst: jest.fn() },
    membership: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    notification: { create: jest.fn(), upsert: jest.fn() },
    auditEvent: { create: jest.fn() },
    $transaction: jest.fn(),
  };
  db.$transaction.mockImplementation((input: any) =>
    Array.isArray(input) ? Promise.all(input) : input(db),
  );
  return db;
}

const service = (db: any) =>
  new AttendanceAdjustmentsService(db, new AccessService(db));

describe('attendance adjustments by permission', () => {
  it('notifies everyone whose attendance.adjustment.approve reaches the employee', async () => {
    const db = database();
    db.membership.findMany.mockResolvedValue([
      {
        id: 'mgr',
        userId: 'user-mgr',
        employeeId: 'mgr',
        isOwner: false,
        roleAssignments: [
          {
            id: 'ra',
            role: {
              id: 'r',
              key: 'line_manager',
              name: 'Line manager',
              active: true,
              permissions: [
                {
                  permission: 'attendance.adjustment.approve',
                  scope: 'DIRECT_REPORTS',
                },
              ],
            },
            locations: [],
            departments: [],
          },
        ],
        extraPermissions: [],
      },
    ]);
    const result = await service(db).create(member('emp'), {
      idempotencyKey: '00000000-0000-4000-8000-000000000001',
      date: '2026-11-24',
      requestedClockIn: '2026-11-24T09:00:00.000Z',
      reason: 'Forgot to clock in',
    });
    expect(result.data).toMatchObject({
      status: RequestStatus.PENDING,
      approvalStage: null,
    });
    expect(
      db.notification.upsert.mock.calls.map(
        ([call]: any) => call.create.userId,
      ),
    ).toEqual(['user-mgr']);
  });

  it('refuses a viewer, your own request, and hides it from outsiders', async () => {
    const db = database();
    const viewer = actor('v', [grant('attendance.view', 'COMPANY')]);
    await expect(
      service(db).decide(member('v'), viewer, 'adj', { decision: 'APPROVE' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    const self = {
      ...actor('emp', []),
      isOwner: true,
    };
    await expect(
      service(db).decide(member('emp'), self, 'adj', { decision: 'APPROVE' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    db.employee.count.mockResolvedValue(0);
    const outsider = actor('o', [
      grant('attendance.adjustment.approve', 'ASSIGNED', ['branch-b']),
    ]);
    await expect(
      service(db).decide(member('o'), outsider, 'adj', { decision: 'APPROVE' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service(db).detail(member('o'), outsider, 'adj'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(db.attendanceAdjustment.update).not.toHaveBeenCalled();
  });

  it('refuses a direct correction outside attendance.correct', async () => {
    const db = database();
    db.employee.count.mockResolvedValue(0);
    const hr = actor('hr', [grant('attendance.correct', 'ASSIGNED', ['b'])]);
    await expect(
      service(db).correct(member('hr'), hr, {
        idempotencyKey: '00000000-0000-4000-8000-000000000002',
        employeeId: 'emp',
        date: '2026-11-24',
        requestedClockIn: '2026-11-24T09:00:00.000Z',
        reason: 'Correction',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(db.attendanceAdjustment.create).not.toHaveBeenCalled();
  });

  it('scopes the pending queue and the adjustment list', async () => {
    const db = database();
    const hr = actor('hr', [
      grant('attendance.view', 'ASSIGNED', ['branch-a']),
      grant('attendance.adjustment.approve', 'ASSIGNED', ['branch-a']),
    ]);
    const q = { page: 1, pageSize: 20 } as never;
    await service(db).pending(member('hr'), hr, q);
    expect(
      db.attendanceAdjustment.findMany.mock.calls[0][0].where,
    ).toMatchObject({
      AND: [{ employee: branchA, NOT: { employeeId: 'hr' } }],
      status: { in: [RequestStatus.PENDING] },
    });
    await service(db).listReachable(member('hr'), hr, q);
    expect(db.attendanceAdjustment.findMany.mock.calls[1][0].where.AND).toEqual(
      [{ OR: [{ employee: branchA }, { employee: branchA }] }],
    );
  });
});

describe('attendance views by permission', () => {
  function controller(db: any) {
    const attendance = {
      calendar: jest.fn(),
      history: jest.fn(),
      employeeCalendar: jest.fn(),
    };
    return {
      attendance,
      controller: new AttendanceController(
        attendance as never,
        {} as never,
        new AccessService(db),
      ),
    };
  }
  const req = (a: Actor) =>
    ({ actor: a, membership: member(a.employeeId) }) as never;

  it('limits the company calendar and history to attendance.view', async () => {
    const { attendance, controller: c } = controller(database());
    const hr = actor('hr', [
      grant('attendance.view', 'ASSIGNED', ['branch-a']),
    ]);
    await c.calendar(req(hr), { year: 2026, month: 11 } as never);
    expect(attendance.calendar.mock.calls[0][4]).toEqual(branchA.is);
    await c.all(req(hr), { from: '2026-11-01', to: '2026-11-30' } as never);
    expect(attendance.history.mock.calls[0][3]).toEqual(branchA.is);
  });

  it('hides another employee calendar outside attendance.view', async () => {
    const db = database();
    db.employee.count.mockResolvedValue(0);
    const { attendance, controller: c } = controller(db);
    const hr = actor('hr', [
      grant('attendance.view', 'ASSIGNED', ['branch-b']),
    ]);
    await expect(
      c.employeeCalendar(req(hr), 'emp', { year: 2026, month: 11 } as never),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(attendance.employeeCalendar).not.toHaveBeenCalled();
  });
});
