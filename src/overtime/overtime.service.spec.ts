import { Prisma } from '@prisma/client';
import { OvertimeService } from './overtime.service';

const membership = {
  id: 'membership',
  userId: 'user',
  companyId: 'company',
  employeeId: 'employee',
  roles: ['EMPLOYEE'],
  active: true,
} as any;

const grant = (permission: string, scope: string) => ({
  permission: permission as never,
  scope: scope as never,
  locationIds: [],
  departmentIds: [],
});
const actorOf = (m: any, grants: ReturnType<typeof grant>[]) => ({
  membershipId: m.id,
  companyId: m.companyId,
  userId: m.userId,
  employeeId: m.employeeId,
  isOwner: false,
  grants,
});
/** An employee who may submit their own overtime. */
const self = actorOf(membership, [grant('overtime.apply', 'OWN')]);

function database() {
  const db: any = {
    employee: { findFirst: jest.fn(), count: jest.fn() },
    department: { findMany: jest.fn().mockResolvedValue([]) },
    membership: {
      findFirst: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
    },
    payrollSettings: { findUnique: jest.fn() },
    overtimeRequest: {
      create: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    storedFile: { findMany: jest.fn() },
    auditEvent: { create: jest.fn(), findFirst: jest.fn() },
    $transaction: jest.fn(),
  };
  db.$transaction.mockImplementation((callback: (tx: any) => unknown) =>
    callback(db),
  );
  return db;
}

function weeklySchedule(
  overrides: Record<string, { startTime: string; endTime: string } | undefined>,
) {
  return {
    days: [
      'Monday',
      'Tuesday',
      'Wednesday',
      'Thursday',
      'Friday',
      'Saturday',
      'Sunday',
    ].map((day) => ({
      day,
      isWorkingDay: !!overrides[day],
      startTime: overrides[day]?.startTime ?? '09:00',
      endTime: overrides[day]?.endTime ?? '18:00',
      breakStartTime: '',
      breakEndTime: '',
    })),
  };
}

describe('OvertimeService', () => {
  it('calculates duration, break time and configured earning details on create', async () => {
    const db = database();
    db.employee.findFirst.mockResolvedValue({
      id: 'employee',
      joinedDate: new Date('2026-01-01T00:00:00.000Z'),
      departmentId: 'department',
      managerId: 'manager',
      department: { id: 'department', name: 'Operations' },
    });
    db.payrollSettings.findUnique.mockResolvedValue({
      normalWorkingDayMultiplier: new Prisma.Decimal('1.5'),
      normalWorkingDayEarningCode: 'OT',
    });
    db.membership.findFirst.mockResolvedValue({ id: 'manager-membership' });
    db.overtimeRequest.create.mockImplementation(({ data }: any) => ({
      ...data,
      employee: {
        id: 'employee',
        employeeNo: 'EMP-001',
        name: 'Alex',
        managerId: 'manager',
      },
      department: { id: 'department', code: 'OPS', name: 'Operations' },
      files: [],
    }));

    const result = await new OvertimeService(db).create(membership, self, {
      requestDate: '2026-10-05',
      overtimeDate: '2026-10-03',
      overtimeType: 'NORMAL_WORKING_DAY',
      startTime: '18:00',
      endTime: '21:00',
      breakDurationMinutes: 30,
      description: 'Month-end report',
    });

    expect(db.overtimeRequest.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          totalMinutes: 180,
          netMinutes: 150,
          earningCode: 'OT',
          hourlyRateMultiplier: expect.any(Prisma.Decimal),
          status: 'PENDING',
          approvalStage: null,
          pendingApproverMembershipId: null,
        }),
      }),
    );
    expect(result.data).toEqual(
      expect.objectContaining({
        requestDate: '2026-10-05',
        overtimeDate: '2026-10-03',
        hourlyRateMultiplier: 1.5,
        employee: expect.objectContaining({ name: 'Alex' }),
        department: expect.objectContaining({ name: 'Operations' }),
      }),
    );
    expect(result.data).not.toHaveProperty('employeeName');
    expect(result.data).not.toHaveProperty('departmentName');
  });

  it('auto-approves overtime entered by a holder of overtime.skip_approval', async () => {
    const db = database();
    db.employee.findFirst.mockResolvedValue({
      id: 'employee',
      joinedDate: new Date('2026-01-01T00:00:00.000Z'),
      departmentId: 'department',
      managerId: null,
      department: { id: 'department', name: 'Operations' },
    });
    db.payrollSettings.findUnique.mockResolvedValue({
      normalWorkingDayMultiplier: new Prisma.Decimal('1.5'),
      normalWorkingDayEarningCode: 'OT',
    });
    db.overtimeRequest.create.mockImplementation(({ data }: any) => ({
      id: 'overtime',
      ...data,
      employee: { id: 'employee', managerId: null },
      department: null,
      files: [],
    }));

    const hrMember = {
      ...membership,
      userId: 'hr-user',
      employeeId: 'hr-employee',
    };
    const result = await new OvertimeService(db).create(
      hrMember,
      actorOf(hrMember, [
        grant('overtime.apply_on_behalf', 'COMPANY'),
        grant('overtime.skip_approval', 'COMPANY'),
      ]),
      {
        employeeId: 'employee',
        requestDate: '2026-10-05',
        overtimeDate: '2026-10-03',
        overtimeType: 'NORMAL_WORKING_DAY',
        startTime: '18:00',
        endTime: '21:00',
        breakDurationMinutes: 0,
        description: 'Month-end report',
      },
    );

    expect(result.data).toMatchObject({
      status: 'APPROVED',
      approvalStage: null,
      decidedBy: 'hr-user',
    });
  });

  it('keeps your own request pending in a single approval step', async () => {
    const db = database();
    db.employee.findFirst.mockResolvedValue({
      id: 'employee',
      joinedDate: new Date('2026-01-01T00:00:00.000Z'),
      departmentId: null,
      managerId: null,
      department: null,
    });
    db.payrollSettings.findUnique.mockResolvedValue({
      normalWorkingDayMultiplier: new Prisma.Decimal('1.5'),
      normalWorkingDayEarningCode: 'OT',
    });
    db.overtimeRequest.create.mockImplementation(({ data }: any) => ({
      id: 'overtime',
      ...data,
      employee: { id: 'employee', managerId: null },
      department: null,
      files: [],
    }));

    const result = await new OvertimeService(db).create(membership, self, {
      requestDate: '2026-10-05',
      overtimeDate: '2026-10-03',
      overtimeType: 'NORMAL_WORKING_DAY',
      startTime: '18:00',
      endTime: '21:00',
      breakDurationMinutes: 0,
      description: 'Month-end report',
    });

    expect(result.data).toMatchObject({
      status: 'PENDING',
      approvalStage: null,
      decidedBy: null,
    });
  });

  it('rejects overtime that overlaps the working hours for its weekday', async () => {
    const db = database();
    db.employee.findFirst.mockResolvedValue({
      id: 'employee',
      joinedDate: new Date('2026-01-01T00:00:00.000Z'),
      departmentId: null,
      managerId: null,
      department: null,
      schedule: {
        active: true,
        scheduleDays: weeklySchedule({
          Monday: { startTime: '09:00', endTime: '18:00' },
          Tuesday: { startTime: '10:00', endTime: '16:00' },
        }),
      },
      employeeWorkSchedule: null,
    });

    await expect(
      new OvertimeService(db).create(membership, self, {
        requestDate: '2026-10-05',
        overtimeDate: '2026-10-05',
        overtimeType: 'NORMAL_WORKING_DAY',
        startTime: '17:30',
        endTime: '18:30',
        breakDurationMinutes: 0,
        description: 'Overlapping overtime',
      }),
    ).rejects.toMatchObject({
      response: { code: 'OVERTIME_OVERLAPS_WORKING_HOURS' },
    });
    expect(db.overtimeRequest.create).not.toHaveBeenCalled();
  });

  it('uses the matching weekday hours instead of one weekly time range', async () => {
    const db = database();
    db.employee.findFirst.mockResolvedValue({
      id: 'employee',
      joinedDate: new Date('2026-01-01T00:00:00.000Z'),
      departmentId: null,
      managerId: null,
      department: null,
      schedule: {
        active: true,
        scheduleDays: weeklySchedule({
          Monday: { startTime: '09:00', endTime: '18:00' },
          Tuesday: { startTime: '10:00', endTime: '16:00' },
        }),
      },
      employeeWorkSchedule: null,
    });
    db.payrollSettings.findUnique.mockResolvedValue({
      normalWorkingDayMultiplier: new Prisma.Decimal('1.5'),
      normalWorkingDayEarningCode: 'OT',
    });
    db.overtimeRequest.create.mockImplementation(({ data }: any) => ({
      id: 'overtime',
      ...data,
      employee: { id: 'employee', managerId: null },
      department: null,
      files: [],
    }));

    const result = await new OvertimeService(db).create(membership, self, {
      requestDate: '2026-10-06',
      overtimeDate: '2026-10-06',
      overtimeType: 'NORMAL_WORKING_DAY',
      startTime: '16:00',
      endTime: '18:00',
      breakDurationMinutes: 0,
      description: 'Tuesday overtime',
    });

    expect(result.data).toMatchObject({ status: 'PENDING' });
  });

  it('does not allow the creator to approve the request', async () => {
    const db = database();
    db.overtimeRequest.findUnique.mockResolvedValue({
      id: 'overtime',
      employeeId: 'another-employee',
      status: 'PENDING',
      approvalStage: 'MANAGER',
      employee: { managerId: 'employee' },
    });
    db.auditEvent.findFirst.mockResolvedValue({ id: 'creation-audit' });
    db.employee.count.mockResolvedValue(1);
    const manager = actorOf(membership, [
      grant('overtime.approve', 'DIRECT_REPORTS'),
    ]);

    await expect(
      new OvertimeService(db).decide(membership, manager, 'overtime', {
        decision: 'APPROVE',
      }),
    ).rejects.toMatchObject({
      message: 'You cannot approve an overtime request that you created.',
    });
  });

  it('enforces the configured minimum overtime duration', async () => {
    const db = database();
    db.employee.findFirst.mockResolvedValue({
      id: 'employee',
      joinedDate: new Date('2026-01-01T00:00:00.000Z'),
      departmentId: null,
      managerId: null,
      department: null,
    });
    db.payrollSettings.findUnique.mockResolvedValue({
      minimumOvertimeDuration: '60_MINUTES',
      normalWorkingDayMultiplier: new Prisma.Decimal('1.5'),
      normalWorkingDayEarningCode: 'OT',
    });

    await expect(
      new OvertimeService(db).create(membership, self, {
        requestDate: '2026-10-05',
        overtimeDate: '2026-10-03',
        overtimeType: 'NORMAL_WORKING_DAY',
        startTime: '18:00',
        endTime: '18:45',
        breakDurationMinutes: 0,
        description: 'Short overtime',
      }),
    ).rejects.toMatchObject({ response: { code: 'OVERTIME_BELOW_MINIMUM' } });
  });
});
