import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Membership, Prisma } from '@prisma/client';
import { Actor, Grant } from '../auth/access';
import { AccessService } from '../auth/access.service';
import { PermissionKey } from '../auth/permissions';
import { LeaveService } from './leave.service';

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

const employee = {
  id: 'emp',
  employeeNo: 'E1',
  managerId: null,
  departmentId: null,
  positionId: null,
  locationId: 'branch-a',
};

const request = {
  id: 'leave',
  companyId: 'company',
  employeeId: 'emp',
  policyId: 'policy',
  status: 'PENDING',
  paid: false,
  startDate: new Date('2099-01-05'),
  endDate: new Date('2099-01-05'),
  days: new Prisma.Decimal(1),
};

function database() {
  const db: any = {
    employee: {
      findFirst: jest.fn().mockResolvedValue(null),
      count: jest.fn().mockResolvedValue(1),
    },
    department: { findMany: jest.fn().mockResolvedValue([]) },
    payrollSettings: { findUnique: jest.fn().mockResolvedValue(null) },
    payrollRun: { count: jest.fn().mockResolvedValue(0) },
    leaveRequest: {
      create: jest.fn(({ data }: any) => ({ id: 'leave', ...data })),
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn().mockResolvedValue(request),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      update: jest.fn(({ data }: any) => ({ ...request, ...data })),
    },
    leaveEvent: { create: jest.fn() },
    auditEvent: { create: jest.fn() },
    membership: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    notification: { create: jest.fn(), upsert: jest.fn() },
    $transaction: jest.fn(),
  };
  db.$transaction.mockImplementation((input: any) =>
    Array.isArray(input) ? Promise.all(input) : input(db),
  );
  return db;
}

/** A service whose date, balance and numbering checks always pass. */
function service(db: any, approval = 'MANAGER_HR') {
  const leave = new LeaveService(
    db,
    { generate: jest.fn().mockResolvedValue('AL-1') } as never,
    new AccessService(db),
  );
  jest.spyOn(leave, 'eligibility').mockImplementation(
    async (_tx, _m, _actor, _d, target) =>
      ({
        employee: target ? employee : { ...employee, id: 'emp' },
        policy: { id: 'policy', code: 'AL', paid: false, approval },
        start: request.startDate,
        end: request.endDate,
        requestDate: request.startDate,
        days: 1,
        daySnapshot: {},
      }) as never,
  );
  return leave;
}

const input = {
  policyId: 'policy',
  startDate: '2099-01-05',
  endDate: '2099-01-05',
  halfDay: false,
  reason: 'Trip',
} as never;

describe('leave by permission', () => {
  it('auto-approves leave entered by a holder of leave.skip_approval', async () => {
    const db = database();
    const hr = actor('hr', [
      grant('leave.apply_on_behalf', 'COMPANY'),
      grant('leave.skip_approval', 'COMPANY'),
    ]);
    const result = await service(db).create(member('hr'), hr, {
      ...(input as object),
      employeeId: 'emp',
    } as never);
    expect(result.data).toMatchObject({
      status: 'APPROVED',
      approvalStage: null,
    });
    expect(db.membership.findMany).not.toHaveBeenCalled();
  });

  it('treats MANAGER, MANAGER_HR and HR_ONLY policies as one approval step', async () => {
    for (const approval of ['MANAGER', 'MANAGER_HR', 'HR_ONLY']) {
      const db = database();
      const self = actor('emp', [grant('leave.apply', 'OWN')]);
      const result = await service(db, approval).create(
        member('emp'),
        self,
        input,
      );
      expect(result.data).toMatchObject({
        status: 'PENDING',
        approvalStage: null,
      });
    }
  });

  it('approves at once under a NO_APPROVAL policy', async () => {
    const db = database();
    const self = actor('emp', [grant('leave.apply', 'OWN')]);
    const result = await service(db, 'NO_APPROVAL').create(
      member('emp'),
      self,
      input,
    );
    expect(result.data.status).toBe('APPROVED');
  });

  it('notifies everyone whose leave.approve reaches the applicant', async () => {
    const db = database();
    const row = (id: string, employeeId: string, g: Grant[]) => ({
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
            permissions: g.map(({ permission, scope }) => ({
              permission,
              scope,
            })),
          },
          locations: (g[0]?.locationIds ?? []).map((locationId) => ({
            locationId,
          })),
          departments: [],
        },
      ],
      extraPermissions: [],
    });
    db.membership.findMany.mockResolvedValue([
      row('hr-a', 'a', [grant('leave.approve', 'ASSIGNED', ['branch-a'])]),
      row('hr-b', 'b', [grant('leave.approve', 'ASSIGNED', ['branch-b'])]),
    ]);
    const self = actor('emp', [grant('leave.apply', 'OWN')]);
    await service(db).create(member('emp'), self, input);
    const recipients = db.notification.upsert.mock.calls.map(
      ([call]: any) => call.create.userId,
    );
    expect(recipients).toEqual(['user-hr-a']);
  });

  it('decides in one step when leave.approve reaches the employee', async () => {
    const db = database();
    const approver = actor('mgr', [grant('leave.approve', 'DIRECT_REPORTS')]);
    await service(db).decide(member('mgr'), approver, 'leave', {
      decision: 'APPROVE',
    });
    expect(db.leaveRequest.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'APPROVED',
          approvalStage: null,
        }),
      }),
    );
  });

  it('refuses a viewer without approval rights and hides leave from others', async () => {
    const db = database();
    const viewer = actor('v', [grant('leave.view', 'COMPANY')]);
    await expect(
      service(db).decide(member('v'), viewer, 'leave', { decision: 'APPROVE' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    db.employee.count.mockResolvedValue(0);
    const outsider = actor('o', [
      grant('leave.approve', 'ASSIGNED', ['branch-b']),
    ]);
    await expect(
      service(db).decide(member('o'), outsider, 'leave', {
        decision: 'APPROVE',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service(db).cancel(member('o'), outsider, 'leave'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(db.leaveRequest.update).not.toHaveBeenCalled();
  });

  it('hides balances outside leave.view and leave.approve', async () => {
    const db = database();
    db.employee.count.mockResolvedValue(0);
    const outsider = actor('o', [grant('leave.view', 'DIRECT_REPORTS')]);
    await expect(
      service(db).balance(member('o'), outsider, {}, 'emp'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('filters your own applications by status but counts every status', async () => {
    const db = database();
    db.employee.findFirst.mockResolvedValue({ id: 'emp' });
    // The total (status in [PENDING]) and the PENDING count are 2; others 1.
    db.leaveRequest.count.mockImplementation(async ({ where }: any) =>
      where.status?.in || where.status === 'PENDING' ? 2 : 1,
    );
    const self = actor('emp', [grant('leave.view', 'OWN')]);
    const result = await service(db).list(member('emp'), self, {
      page: 1,
      pageSize: 20,
      statuses: ['PENDING'],
    } as never);
    expect(db.leaveRequest.findMany.mock.calls[0][0].where).toMatchObject({
      employeeId: 'emp',
      status: { in: ['PENDING'] },
    });
    expect(result.meta.total).toBe(2);
    // Counts ignore the statuses filter: one call per status, plain status.
    expect(result.meta.summary?.statusCounts).toEqual({
      PENDING: 2,
      APPROVED: 1,
      REJECTED: 1,
      CANCELLED: 1,
      PAID: 1,
      ALL: 6,
    });
  });

  it('lists every status when no statuses filter is given', async () => {
    const db = database();
    db.employee.findFirst.mockResolvedValue({ id: 'emp' });
    const self = actor('emp', [grant('leave.view', 'OWN')]);
    await service(db).list(member('emp'), self, {
      page: 1,
      pageSize: 20,
    } as never);
    expect(db.leaveRequest.findMany.mock.calls[0][0].where.status).toBe(
      undefined,
    );
  });

  it('queues only pending leave the approver reaches, never their own', async () => {
    const db = database();
    const approver = actor('hr', [
      grant('leave.approve', 'ASSIGNED', ['branch-a']),
    ]);
    await service(db).pending(member('hr'), approver, {
      page: 1,
      pageSize: 20,
    } as never);
    expect(db.leaveRequest.findMany.mock.calls[0][0].where).toMatchObject({
      companyId: 'company',
      employee: {
        is: {
          companyId: 'company',
          OR: [{ AND: [{ locationId: { in: ['branch-a'] } }] }],
        },
      },
      NOT: { employeeId: 'hr' },
    });
  });
});
