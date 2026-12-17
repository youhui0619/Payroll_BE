import { AttendanceService } from '../attendance/attendance.service';
import { LeaveService, workingDays } from '../leave/leave.service';
import { AccessService } from '../auth/access.service';
import { ClaimsService } from '../claims/claims.service';
import { Membership, Prisma } from '@prisma/client';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
const member = {
  id: 'membership',
  userId: 'user',
  companyId: 'company',
  employeeId: 'employee',
  roles: ['EMPLOYEE'],
  active: true,
} as Membership;
const act = (m: any) => ({
  membershipId: m.id,
  companyId: m.companyId,
  userId: m.userId,
  employeeId: m.employeeId,
  // Legacy admin roles in these fixtures stand for full access.
  isOwner: (m.roles ?? []).some((role: string) =>
    ['OWNER', 'HR', 'FINANCE'].includes(role),
  ),
  grants: (['leave.view', 'leave.apply'] as const).map((permission) => ({
    permission,
    scope: 'OWN' as const,
    locationIds: [],
    departmentIds: [],
  })),
});
function database() {
  const tx: any = {
    employee: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'employee',
        joinedDate: new Date('2026-01-01'),
      }),
      findUniqueOrThrow: jest.fn().mockResolvedValue({
        id: 'employee',
        active: true,
        joinedDate: new Date('2020-01-01'),
      }),
      findMany: jest.fn(),
      findUnique: jest.fn(),
      count: jest.fn(),
    },
    company: {
      findUniqueOrThrow: jest
        .fn()
        .mockResolvedValue({ timezone: 'Asia/Kuala_Lumpur' }),
    },
    attendanceSession: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    leaveRequest: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      aggregate: jest.fn(),
      count: jest.fn(),
      groupBy: jest.fn(),
      update: jest.fn(),
    },
    overtimeRequest: { findMany: jest.fn() },
    publicHoliday: { findMany: jest.fn() },
    leaveLedger: {
      findMany: jest.fn().mockResolvedValue([]),
      aggregate: jest.fn(),
      create: jest.fn(),
      groupBy: jest.fn(),
    },
    leavePolicy: {
      findMany: jest.fn(),
      findUniqueOrThrow: jest.fn().mockResolvedValue({
        id: 'policy',
        paid: true,
        entitlementGrantMethod: 'MANUAL',
      }),
    },
    payrollRun: { count: jest.fn().mockResolvedValue(0) },
    leaveEvent: { create: jest.fn() },
    claim: { findUnique: jest.fn(), update: jest.fn() },
    claimEvent: { create: jest.fn() },
    auditEvent: { create: jest.fn() },
    $transaction: jest.fn(),
  };
  tx.$transaction.mockImplementation((input) =>
    Array.isArray(input) ? Promise.all(input) : input(tx),
  );
  return tx;
}
describe('work calendar', () => {
  it('excludes weekends and holiday ranges', () => {
    expect(
      workingDays(
        new Date('2026-11-02'),
        new Date('2026-11-08'),
        [1, 2, 3, 4, 5],
        [
          {
            startDate: new Date('2026-11-04'),
            endDate: new Date('2026-11-05'),
          },
        ],
      ),
    ).toBe(3);
  });
  it('supports non-Monday work weeks', () => {
    expect(
      workingDays(
        new Date('2026-11-01'),
        new Date('2026-11-07'),
        [0, 1, 2, 3, 4],
        [],
      ),
    ).toBe(5);
  });
});
describe('clocking', () => {
  it('replays a matching idempotency key without creating another event', async () => {
    const db = database();
    db.attendanceSession.findFirst.mockResolvedValueOnce({ id: 'old' });
    expect(await new AttendanceService(db).clock(member, 'key', 'IN')).toEqual({
      data: { id: 'old' },
    });
    expect(db.attendanceSession.create).not.toHaveBeenCalled();
  });
  it('rejects duplicate clock in', async () => {
    const db = database();
    db.attendanceSession.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'open' });
    await expect(
      new AttendanceService(db).clock(member, 'key', 'IN'),
    ).rejects.toMatchObject({ response: { code: 'ALREADY_CLOCKED_IN' } });
  });
  it('rejects clock out without a session', async () => {
    const db = database();
    db.attendanceSession.findFirst.mockResolvedValue(null);
    await expect(
      new AttendanceService(db).clock(member, 'key', 'OUT'),
    ).rejects.toMatchObject({ response: { code: 'NOT_CLOCKED_IN' } });
  });
  it('uses server timestamps and tenant scope', async () => {
    const db = database();
    db.attendanceSession.findFirst.mockResolvedValue(null);
    db.attendanceSession.create.mockResolvedValue({ id: 'new' });
    await new AttendanceService(db).clock(member, 'key', 'IN');
    expect(db.attendanceSession.create).toHaveBeenCalledWith({
      data: {
        companyId: 'company',
        employeeId: 'employee',
        date: expect.any(Date),
        clockIn: expect.any(Date),
        clockInKey: 'key',
      },
    });
    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: 'Serializable',
    });
  });
});

describe('employee attendance calendar', () => {
  it('returns one employee calendar for the requested month', async () => {
    const db = database();
    db.employee.findFirst.mockResolvedValue({ id: 'employee', active: true });
    db.employee.findMany.mockResolvedValue([
      {
        id: 'employee',
        employeeNo: 'EMP-001',
        name: 'Alex',
        departmentId: 'department',
        department: { id: 'department', code: 'OPS', name: 'Operations' },
      },
    ]);
    db.attendanceSession.findMany.mockResolvedValue([]);
    db.leaveRequest.findMany.mockResolvedValue([]);
    db.overtimeRequest.findMany.mockResolvedValue([]);
    db.publicHoliday.findMany.mockResolvedValue([]);

    const result = await new AttendanceService(db).employeeCalendar(
      member,
      'employee',
      { year: 2026, month: 11 } as any,
    );

    expect(db.employee.findFirst).toHaveBeenCalledWith({
      where: { companyId: 'company', id: 'employee', active: true },
    });
    expect(db.employee.findMany).toHaveBeenCalledWith({
      where: { companyId: 'company', id: 'employee' },
      select: {
        id: true,
        employeeNo: true,
        name: true,
        departmentId: true,
        department: { select: { id: true, code: true, name: true } },
      },
      orderBy: [{ employeeNo: 'asc' }, { id: 'asc' }],
      take: 501,
    });
    expect(result.data).toMatchObject({
      year: 2026,
      month: 11,
      startDate: '2026-11-01',
      endDate: '2026-11-30',
    });
    expect(result.data.employees).toHaveLength(1);
    expect(result.data.employees[0]).toMatchObject({
      employeeId: 'employee',
      employeeNo: 'EMP-001',
      days: expect.any(Array),
      summary: {
        presentDays: 0,
        leaveDays: 0,
        overtimeMinutes: 0,
        workedMinutes: 0,
      },
    });
    expect(result.data.employees[0].days).toHaveLength(30);
  });
});
const leave = {
  id: 'leave',
  companyId: 'company',
  employeeId: 'employee',
  policyId: 'policy',
  status: 'PENDING',
  approvalStage: 'HR',
  days: new Prisma.Decimal(2),
  startDate: new Date('2099-01-01'),
  endDate: new Date('2099-01-02'),
  paid: true,
  approval: 'HR_ONLY',
  managerId: 'manager',
};
describe('leave balances and decisions', () => {
  it('returns a paginated leave overview with FE filters and balances', async () => {
    const db = database();
    db.employee.findMany.mockResolvedValue([
      {
        id: 'employee',
        employeeNo: 'EMP-001',
        name: 'Alex Employee',
        joinedDate: new Date('2020-01-01'),
        active: true,
        leavePolicyCodes: ['AL'],
        department: { id: 'department', name: 'Operations' },
      },
    ]);
    db.employee.count.mockResolvedValue(1);
    db.leavePolicy.findMany.mockResolvedValue([
      {
        id: 'policy',
        code: 'AL',
        name: 'Annual Leave',
        paid: true,
        active: true,
      },
      {
        id: 'medical-policy',
        code: 'ML',
        name: 'Medical Leave',
        paid: true,
        active: true,
      },
    ]);
    const entry = {
      employeeId: 'employee',
      policyId: 'policy',
      year: 2026,
      createdAt: new Date('2026-01-01'),
    };
    db.leaveLedger.findMany.mockResolvedValue([
      { ...entry, kind: 'ADJUSTMENT', days: new Prisma.Decimal(14) },
      { ...entry, kind: 'USAGE', days: new Prisma.Decimal(-2) },
    ]);
    db.leaveRequest.findMany.mockResolvedValue([
      {
        ...entry,
        startDate: new Date('2026-11-01'),
        days: new Prisma.Decimal(1),
      },
    ]);
    db.leaveRequest.groupBy.mockResolvedValue([]);

    const result = await new LeaveService(db).overview(
      { ...member, roles: ['HR'] },
      act({ ...member, roles: ['HR'] }),
      {
        page: 1,
        pageSize: 20,
        search: 'Alex',
        departmentId: 'department',
        active: true,
        year: 2026,
        month: 11,
      },
    );

    expect(db.employee.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          active: true,
          departmentId: 'department',
          OR: expect.any(Array),
        }),
        skip: 0,
        take: 20,
      }),
    );
    expect(result.data[0]).toMatchObject({
      id: 'employee',
      employeeNo: 'EMP-001',
      balances: {
        AL: expect.objectContaining({
          entitled: 14,
          taken: 2,
          reserved: 1,
          balance: 12,
          available: 11,
          assigned: true,
        }),
        ML: {
          entitled: 0,
          taken: 0,
          reserved: 0,
          balance: 0,
          available: 0,
          assigned: false,
        },
      },
    });
    expect(result.meta).toMatchObject({
      total: 1,
      year: 2026,
      month: 11,
      asAt: '2026-11-30',
    });
  });

  it('lists leave records for one employee with pagination and status counts', async () => {
    const db = database();
    db.employee.findUnique.mockResolvedValue({ id: 'employee' });
    db.leaveRequest.findMany.mockResolvedValue([
      {
        ...leave,
        requestDate: new Date('2026-11-01'),
        startDate: new Date('2026-11-10'),
        endDate: new Date('2026-11-11'),
        employee: {
          id: 'employee',
          employeeNo: 'EMP-001',
          name: 'Alex Employee',
          department: { id: 'department', name: 'Operations' },
        },
        files: [],
      },
    ]);
    db.leaveRequest.count.mockResolvedValueOnce(1).mockResolvedValue(0);

    const result = await new LeaveService(db).list(
      { ...member, roles: ['HR'] },
      act({ ...member, roles: ['HR'] }),
      { page: 1, pageSize: 20, employeeId: 'employee' },
      true,
    );

    expect(db.leaveRequest.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          companyId: 'company',
          employeeId: 'employee',
          employee: { is: { companyId: 'company' } },
        },
        skip: 0,
        take: 20,
      }),
    );
    expect(result.data).toHaveLength(1);
    expect(result.data[0].employee).toEqual({
      id: 'employee',
      employeeNo: 'EMP-001',
      name: 'Alex Employee',
      department: { id: 'department', name: 'Operations' },
    });
    expect(result.meta).toMatchObject({
      page: 1,
      pageSize: 20,
      total: 1,
      summary: { statusCounts: expect.any(Object) },
    });
  });

  it('lists draft and approval-pending requests by default', async () => {
    const db = database();
    db.leaveRequest.findMany.mockResolvedValue([]);
    db.leaveRequest.count.mockResolvedValue(0);

    await new LeaveService(db).pending(
      { ...member, roles: ['OWNER'] },
      act({ ...member, roles: ['OWNER'] }),
      { page: 1, pageSize: 20 },
    );

    expect(db.leaveRequest.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          companyId: 'company',
          status: { in: ['PENDING'] },
        }),
      }),
    );
  });

  it('includes employee details in pending leave results', async () => {
    const db = database();
    db.leaveRequest.findMany.mockResolvedValue([
      {
        ...leave,
        employee: {
          id: 'employee',
          employeeNo: 'EMP-001',
          name: 'Alex Employee',
          department: { id: 'department', code: 'OPS', name: 'Operations' },
          position: {
            id: 'position',
            code: 'DEV',
            title: 'Developer',
            jobLevel: 'L2',
          },
        },
        policy: {},
        files: [],
      },
    ]);
    db.leaveRequest.count.mockResolvedValue(1);

    const result = await new LeaveService(db).pending(
      { ...member, roles: ['OWNER'] },
      act({ ...member, roles: ['OWNER'] }),
      { page: 1, pageSize: 20 },
    );

    expect(result.data[0].employee).toEqual({
      id: 'employee',
      employeeNo: 'EMP-001',
      name: 'Alex Employee',
      department: { id: 'department', code: 'OPS', name: 'Operations' },
      position: {
        id: 'position',
        code: 'DEV',
        title: 'Developer',
        jobLevel: 'L2',
      },
    });
  });

  it('uses statuses supplied by the pending-list caller', async () => {
    const db = database();
    db.leaveRequest.findMany.mockResolvedValue([]);
    db.leaveRequest.count.mockResolvedValue(0);

    await new LeaveService(db).pending(
      { ...member, roles: ['OWNER'] },
      act({ ...member, roles: ['OWNER'] }),
      { page: 1, pageSize: 20, statuses: ['APPROVED', 'REJECTED'] },
    );

    expect(db.leaveRequest.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: { in: ['APPROVED', 'REJECTED'] },
        }),
      }),
    );
  });

  it('returns only the leave policies selected for the employee', async () => {
    const db = database();
    db.employee.findFirst.mockResolvedValue({
      id: 'employee',
      active: true,
      joinedDate: new Date('2020-01-01'),
      leavePolicyCodes: ['AL', 'ML'],
    });
    db.leavePolicy.findMany.mockResolvedValue([
      {
        id: 'annual',
        code: 'AL',
        name: 'Annual Leave',
        paid: true,
        active: true,
      },
      {
        id: 'medical',
        code: 'ML',
        name: 'Medical Leave',
        paid: true,
        active: true,
      },
    ]);
    db.leaveLedger.groupBy.mockResolvedValue([]);
    db.leaveRequest.groupBy.mockResolvedValue([]);

    const result = await new LeaveService(db).balance(member, act(member), {
      year: 2026,
    });

    const policyQuery = db.leavePolicy.findMany.mock.calls[0][0];
    expect(policyQuery.where.AND[0].OR).toEqual([
      { code: { equals: 'AL', mode: 'insensitive' } },
      { code: { equals: 'ML', mode: 'insensitive' } },
    ]);
    expect(result.data.map((policy) => policy.code)).toEqual(['AL', 'ML']);
  });

  it('returns no leave policies when the employee has no selections', async () => {
    const db = database();
    db.employee.findFirst.mockResolvedValue({
      id: 'employee',
      active: true,
      leavePolicyCodes: [],
    });
    db.leavePolicy.findMany.mockResolvedValue([]);
    db.leaveLedger.groupBy.mockResolvedValue([]);
    db.leaveRequest.groupBy.mockResolvedValue([]);

    const result = await new LeaveService(db).balance(member, act(member), {
      year: 2026,
    });

    const policyQuery = db.leavePolicy.findMany.mock.calls[0][0];
    expect(policyQuery.where.AND[0]).toEqual({ code: { in: [] } });
    expect(result.data).toEqual([]);
  });

  it('blocks cancellation and approval in a calculated payroll month', async () => {
    const db = database();
    db.payrollRun.count.mockResolvedValue(1);
    db.leaveRequest.findUnique.mockResolvedValue({
      ...leave,
      status: 'APPROVED',
    });
    await expect(
      new LeaveService(db).cancel(member, act(member), 'leave'),
    ).rejects.toMatchObject({ response: { code: 'PAYROLL_PERIOD_LOCKED' } });
    db.leaveRequest.findUnique.mockResolvedValue(leave);
    await expect(
      new LeaveService(db).decide(
        { ...member, employeeId: null, roles: ['HR'] },
        act({ ...member, employeeId: null, roles: ['HR'] }),
        'leave',
        { decision: 'APPROVE' },
      ),
    ).rejects.toMatchObject({ response: { code: 'PAYROLL_PERIOD_LOCKED' } });
    expect(db.leaveLedger.create).not.toHaveBeenCalled();
    expect(db.leaveRequest.update).not.toHaveBeenCalled();
  });
  it('prevents self approval even for an HR user', async () => {
    const db = database();
    db.leaveRequest.findUnique.mockResolvedValue(leave);
    await expect(
      new LeaveService(db).decide(
        { ...member, roles: ['HR'] },
        act({ ...member, roles: ['HR'] }),
        'leave',
        {
          decision: 'APPROVE',
        },
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('blocks a request against future monthly entitlement even with an old full-year accrual', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-09-22T03:00:00Z'));
    try {
      const db = database();
      const employee = {
        id: 'employee',
        active: true,
        joinedDate: new Date('2026-09-20'),
      };
      const policy = {
        id: 'policy',
        code: 'STUDY',
        paid: true,
        active: true,
        entitlementGrantMethod: 'MONTHLY_ACCRUAL',
        defaultEntitlement: new Prisma.Decimal(8),
      };
      db.employee.findUniqueOrThrow.mockResolvedValue(employee);
      db.leavePolicy.findUniqueOrThrow.mockResolvedValue(policy);
      db.employee.findMany.mockResolvedValue([employee]);
      db.employee.count.mockResolvedValue(1);
      db.leavePolicy.findMany.mockResolvedValue([policy]);
      db.leaveRequest.groupBy.mockResolvedValue([]);
      const service = new LeaveService(db);
      const overview = await service.overview(member, act(member), {
        page: 1,
        pageSize: 10,
        year: 2026,
        month: 9,
      });
      expect(overview.data[0].balances.STUDY).toMatchObject({
        entitled: 0.67,
        balance: 0.67,
        available: 0.67,
        futureEntitlement: 2,
      });
      expect(db.leaveLedger.findMany.mock.calls[0][0].where.OR).toEqual([
        { kind: { in: ['CARRY_FORWARD', 'USAGE', 'REVERSAL'] } },
        {
          kind: 'ADJUSTMENT',
          NOT: { idempotencyKey: { startsWith: 'entitlement-sync:' } },
        },
      ]);
      const request = {
        ...leave,
        startDate: new Date('2026-12-20'),
        days: new Prisma.Decimal(1),
      };
      await expect(service.available(db, request)).rejects.toMatchObject({
        response: { code: 'LEAVE_BALANCE_INSUFFICIENT' },
      });
      jest.setSystemTime(new Date('2026-10-01T03:00:00Z'));
      await expect(service.available(db, request)).resolves.toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('reserves pending applications when checking balance', async () => {
    const db = database();
    db.leaveLedger.findMany.mockResolvedValue([
      {
        employeeId: 'employee',
        policyId: 'policy',
        createdAt: new Date('2020-01-01'),
        year: 2099,
        kind: 'ADJUSTMENT',
        days: new Prisma.Decimal(5),
      },
    ]);
    db.leaveRequest.findMany.mockResolvedValue([
      {
        employeeId: 'employee',
        policyId: 'policy',
        startDate: leave.startDate,
        createdAt: new Date('2020-01-01'),
        days: new Prisma.Decimal(4),
      },
    ]);
    await expect(
      new LeaveService(db).available(db, leave as never),
    ).rejects.toMatchObject({
      response: { code: 'LEAVE_BALANCE_INSUFFICIENT' },
    });
  });
  it('posts approved usage in the same transaction', async () => {
    const db = database();
    db.leaveRequest.findUnique.mockResolvedValue(leave);
    db.leaveLedger.findMany.mockResolvedValue([
      {
        employeeId: 'employee',
        policyId: 'policy',
        createdAt: new Date('2020-01-01'),
        year: 2099,
        kind: 'ADJUSTMENT',
        days: new Prisma.Decimal(5),
      },
    ]);
    db.leaveRequest.update.mockResolvedValue({ ...leave, status: 'APPROVED' });
    await new LeaveService(db).decide(
      { ...member, userId: 'hr', employeeId: null, roles: ['HR'] },
      act({ ...member, userId: 'hr', employeeId: null, roles: ['HR'] }),
      'leave',
      { decision: 'APPROVE' },
    );
    expect(db.leaveLedger.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        idempotencyKey: 'usage:leave',
        days: new Prisma.Decimal(-2),
        year: 2099,
      }),
    });
    expect(db.leaveRequest.update).toHaveBeenCalledWith({
      where: { companyId_id: { companyId: 'company', id: 'leave' } },
      data: expect.objectContaining({ status: 'APPROVED' }),
    });
  });
  it('requires a rejection comment', async () => {
    await expect(
      new LeaveService(database()).decide(member, act(member), 'leave', {
        decision: 'REJECT',
      }),
    ).rejects.toMatchObject({ response: { code: 'COMMENT_REQUIRED' } });
  });
  it('refuses decisions after finalization', async () => {
    const db = database();
    db.leaveRequest.findUnique.mockResolvedValue({
      ...leave,
      status: 'APPROVED',
    });
    await expect(
      new LeaveService(db).decide(
        { ...member, employeeId: null, roles: ['HR'] },
        act({ ...member, employeeId: null, roles: ['HR'] }),
        'leave',
        { decision: 'APPROVE' },
      ),
    ).rejects.toMatchObject({ response: { code: 'INVALID_STATE' } });
  });
  it('reverses approved leave when cancelled', async () => {
    const db = database();
    db.leaveRequest.findUnique.mockResolvedValue({
      ...leave,
      status: 'APPROVED',
    });
    await new LeaveService(db).cancel(member, act(member), 'leave');
    expect(db.leaveLedger.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        idempotencyKey: 'reverse:leave',
        days: new Prisma.Decimal(2),
      }),
    });
  });
});
describe('claim workflow', () => {
  const row = {
    id: 'claim',
    employeeId: 'employee',
    managerId: 'manager',
    status: 'PENDING',
    submittedAt: new Date('2026-01-01T00:00:00.000Z'),
    approvalStage: 'MANAGER',
    paymentMethod: 'BANK_TRANSFER',
    date: new Date('2026-01-01'),
  };
  const claims = (db: any) => new ClaimsService(db, new AccessService(db));
  const actor = (employeeId: string | null, isOwner = false) => ({
    membershipId: 'membership',
    companyId: 'company',
    userId: 'user',
    employeeId,
    isOwner,
    grants: isOwner
      ? []
      : [
          {
            permission: 'claim.approve' as const,
            scope: 'DIRECT_REPORTS' as const,
            locationIds: [],
            departmentIds: [],
          },
        ],
  });
  it('hides the claim from an approver whose scope does not reach the employee', async () => {
    const db = database();
    db.claim.findUnique.mockResolvedValue(row);
    db.employee.count.mockResolvedValue(0);
    await expect(
      claims(db).decide(
        { ...member, employeeId: 'someone' },
        actor('someone'),
        'claim',
        { decision: 'APPROVE' },
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(db.claim.update).not.toHaveBeenCalled();
  });
  it('refuses approving your own claim', async () => {
    const db = database();
    db.claim.findUnique.mockResolvedValue(row);
    await expect(
      claims(db).decide(member, actor('employee', true), 'claim', {
        decision: 'APPROVE',
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('approves in a single step when the approver reaches the employee', async () => {
    const db = database();
    db.claim.findUnique.mockResolvedValue(row);
    db.employee.count.mockResolvedValue(1);
    await claims(db).decide(
      { ...member, employeeId: 'manager' },
      actor('manager'),
      'claim',
      { decision: 'APPROVE' },
    );
    expect(db.claim.update).toHaveBeenCalledWith({
      where: { companyId_id: { companyId: 'company', id: 'claim' } },
      data: expect.objectContaining({
        status: 'APPROVED',
        approvalStage: null,
      }),
    });
  });
  it('blocks standalone payment of payroll claims', async () => {
    const db = database();
    db.claim.findUnique.mockResolvedValue({
      ...row,
      status: 'APPROVED',
      paymentMethod: 'PAYROLL',
    });
    await expect(
      claims(db).pay(member, actor(null, true), 'claim', {
        paymentDate: '2026-02-01',
        paymentReference: 'bank',
      }),
    ).rejects.toMatchObject({ response: { code: 'INVALID_STATE' } });
  });
  it('cannot pay twice', async () => {
    const db = database();
    db.claim.findUnique.mockResolvedValue({ ...row, status: 'PAID' });
    await expect(
      claims(db).pay(member, actor(null, true), 'claim', {
        paymentDate: '2026-02-01',
        paymentReference: 'bank',
      }),
    ).rejects.toMatchObject({ response: { code: 'INVALID_STATE' } });
  });
});
