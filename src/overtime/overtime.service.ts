import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Membership, Prisma, RequestStatus } from '@prisma/client';
import { Database } from '../database.module';
import { paginated } from '../common/page.dto';
import { makeStatusCounts } from '../common/status-summary';
import {
  audit,
  dateOnly,
  dateString,
  DecisionDto,
  decisionComment,
  fail,
  privileged,
  selfEmployee,
} from '../common/domain';
import {
  OvertimeDto,
  OvertimeQueryDto,
  OVERTIME_STATUS_VALUES,
  OVERTIME_TYPES,
  UpdateOvertimeDto,
} from './overtime.dto';

type OvertimeInput = {
  employeeId?: string;
  departmentId?: string;
  requestDate?: string;
  overtimeDate?: string;
  overtimeType?: (typeof OVERTIME_TYPES)[number];
  startTime?: string;
  endTime?: string;
  breakDurationMinutes?: number;
  description?: string;
};

const decimal = (value: Prisma.Decimal | null | undefined, places = 2) =>
  value === null || value === undefined ? null : value.toFixed(places);

const WEEKDAY_NAMES = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
] as const;

type ScheduleDayValue = {
  day?: unknown;
  isWorkingDay?: unknown;
  startTime?: unknown;
  endTime?: unknown;
};

function scheduleDays(value: Prisma.JsonValue | null | undefined) {
  if (Array.isArray(value)) return value as ScheduleDayValue[];
  if (value && typeof value === 'object' && 'days' in value) {
    const days = (value as { days?: unknown }).days;
    if (Array.isArray(days)) return days as ScheduleDayValue[];
  }
  return [];
}

function timeRanges(startMinute: number, endMinute: number) {
  const duration = (endMinute - startMinute + 1440) % 1440 || 1440;
  const absoluteEnd = startMinute + duration;
  return absoluteEnd <= 1440
    ? [[startMinute, absoluteEnd] as const]
    : [[startMinute, 1440] as const, [0, absoluteEnd - 1440] as const];
}

function rangesOverlap(
  firstStart: number,
  firstEnd: number,
  secondStart: number,
  secondEnd: number,
) {
  return timeRanges(firstStart, firstEnd).some(([start, end]) =>
    timeRanges(secondStart, secondEnd).some(
      ([otherStart, otherEnd]) => start < otherEnd && otherStart < end,
    ),
  );
}

@Injectable()
export class OvertimeService {
  constructor(private db: Database) {}

  private async approvalData(
    tx: Prisma.TransactionClient,
    m: Membership,
    employee: { id: string; managerId: string | null },
  ) {
    const manager = employee.managerId
      ? await tx.employee.findFirst({
          where: {
            companyId: m.companyId,
            id: employee.managerId,
            active: true,
          },
          select: { id: true },
        })
      : null;
    const submittedAt = new Date();

    if (manager) {
      const managerMembership = await tx.membership.findFirst({
        where: {
          companyId: m.companyId,
          employeeId: manager.id,
          active: true,
        },
        select: { id: true },
      });
      return {
        status: RequestStatus.PENDING,
        approvalStage: 'MANAGER' as const,
        pendingApproverMembershipId: managerMembership?.id ?? null,
        submittedAt,
        decisionComment: null,
        decidedBy: null,
        decidedAt: null,
      };
    }

    const creatingForAnotherEmployee =
      m.employeeId !== employee.id && privileged(m, ['OWNER', 'HR', 'FINANCE']);
    if (creatingForAnotherEmployee) {
      return {
        status: RequestStatus.APPROVED,
        approvalStage: null,
        pendingApproverMembershipId: null,
        submittedAt,
        decisionComment:
          'Auto-approved: created by HR or owner for an employee without an active reporting manager.',
        decidedBy: m.userId,
        decidedAt: submittedAt,
      };
    }

    return {
      status: RequestStatus.PENDING,
      approvalStage: 'HR' as const,
      pendingApproverMembershipId: null,
      submittedAt,
      decisionComment: null,
      decidedBy: null,
      decidedAt: null,
    };
  }

  private async resolveEmployee(
    tx: Prisma.TransactionClient,
    m: Membership,
    employeeId?: string,
  ) {
    const id = employeeId ?? (await selfEmployee(tx, m)).id;
    if (id !== m.employeeId && !privileged(m, ['OWNER', 'HR', 'FINANCE']))
      throw new ForbiddenException();
    const employee = await tx.employee.findFirst({
      where: { companyId: m.companyId, id, active: true },
      include: {
        department: true,
        schedule: true,
        employeeWorkSchedule: true,
      },
    });
    if (!employee) throw new NotFoundException('Active employee not found.');
    return employee;
  }

  private async values(
    tx: Prisma.TransactionClient,
    m: Membership,
    input: OvertimeInput,
    current?: {
      employeeId: string;
      departmentId: string | null;
      requestDate: Date;
      overtimeDate: Date;
      overtimeType: string;
      startTime: string;
      endTime: string;
      breakDurationMinutes: number;
      description: string;
    },
  ) {
    const employee = await this.resolveEmployee(
      tx,
      m,
      input.employeeId ?? current?.employeeId,
    );
    const departmentId =
      input.departmentId ?? current?.departmentId ?? employee.departmentId;
    if (departmentId && departmentId !== employee.departmentId)
      fail(
        'DEPARTMENT_MISMATCH',
        'The selected department does not match the employee.',
        400,
      );

    const requestDate = input.requestDate
      ? dateOnly(input.requestDate)
      : current?.requestDate;
    const overtimeDate = input.overtimeDate
      ? dateOnly(input.overtimeDate)
      : current?.overtimeDate;
    const overtimeType = input.overtimeType ?? current?.overtimeType;
    const startTime = input.startTime ?? current?.startTime;
    const endTime = input.endTime ?? current?.endTime;
    const breakDurationMinutes =
      input.breakDurationMinutes ?? current?.breakDurationMinutes;
    const description = input.description ?? current?.description;
    if (
      !requestDate ||
      !overtimeDate ||
      !overtimeType ||
      !startTime ||
      !endTime
    )
      fail('INVALID_OVERTIME', 'Complete all overtime details.', 400);
    if (breakDurationMinutes === undefined || breakDurationMinutes < 0)
      fail('INVALID_BREAK', 'Break duration cannot be negative.', 400);
    if (!description?.trim())
      fail('DESCRIPTION_REQUIRED', 'Describe the overtime work.', 400);
    if (overtimeDate < employee.joinedDate)
      fail('OVERTIME_BEFORE_EMPLOYMENT', 'Overtime date precedes employment.');

    const minute = (value: string) => {
      const match = /^(\d{2}):(\d{2})$/.exec(value);
      if (!match || Number(match[1]) > 23 || Number(match[2]) > 59)
        fail('INVALID_TIME', 'Use a valid 24-hour time.', 400);
      return Number(match[1]) * 60 + Number(match[2]);
    };
    const startMinute = minute(startTime);
    const endMinute = minute(endTime);
    const totalMinutes = (endMinute - startMinute + 1440) % 1440;
    if (!totalMinutes)
      fail('INVALID_DURATION', 'Overtime must have a positive duration.', 400);
    if (breakDurationMinutes >= totalMinutes)
      fail(
        'INVALID_BREAK',
        'Break duration must be shorter than overtime.',
        400,
      );

    const configuredSchedule = employee.employeeWorkSchedule?.active
      ? employee.employeeWorkSchedule.scheduleDays
      : employee.schedule?.active
        ? employee.schedule.scheduleDays
        : null;
    const configuredDays = scheduleDays(configuredSchedule);
    let scheduledStartMinute: number | null = null;
    let scheduledEndMinute: number | null = null;

    if (configuredSchedule !== null && configuredSchedule !== undefined) {
      const dayName = WEEKDAY_NAMES[overtimeDate.getUTCDay()];
      const day = configuredDays.find((entry) => entry.day === dayName);
      if (!day)
        fail(
          'INVALID_WORKING_SCHEDULE',
          `The employee's working schedule has no entry for ${dayName}.`,
        );
      if (day.isWorkingDay === true) {
        if (
          typeof day.startTime !== 'string' ||
          typeof day.endTime !== 'string'
        )
          fail(
            'INVALID_WORKING_SCHEDULE',
            `The employee's ${dayName} working hours are invalid.`,
          );
        scheduledStartMinute = minute(day.startTime);
        scheduledEndMinute = minute(day.endTime);
      }
    } else if (employee.schedule?.active) {
      scheduledStartMinute = employee.schedule.startMinute;
      scheduledEndMinute = employee.schedule.endMinute;
    }

    if (
      scheduledStartMinute !== null &&
      scheduledEndMinute !== null &&
      rangesOverlap(
        startMinute,
        endMinute,
        scheduledStartMinute,
        scheduledEndMinute,
      )
    )
      fail(
        'OVERTIME_OVERLAPS_WORKING_HOURS',
        "Overtime cannot overlap the employee's scheduled working hours.",
      );

    const settings = await tx.payrollSettings.findUnique({
      where: { companyId: m.companyId },
    });
    const minimumOvertimeDuration =
      {
        NONE: 0,
        '15_MINUTES': 15,
        '30_MINUTES': 30,
        '60_MINUTES': 60,
      }[settings?.minimumOvertimeDuration ?? 'NONE'] ?? 0;
    const netMinutes = totalMinutes - breakDurationMinutes;
    if (netMinutes < minimumOvertimeDuration)
      fail(
        'OVERTIME_BELOW_MINIMUM',
        `Net overtime must be at least ${minimumOvertimeDuration} minutes.`,
        400,
      );
    const defaults = {
      NORMAL_WORKING_DAY: {
        multiplier: new Prisma.Decimal('1.5'),
        earningCode: 'OT',
      },
      REST_DAY: {
        multiplier: new Prisma.Decimal('2.0'),
        earningCode: 'OT-REST',
      },
      PUBLIC_HOLIDAY: {
        multiplier: new Prisma.Decimal('3.0'),
        earningCode: 'OT-PH',
      },
    } as const;
    const configured = {
      NORMAL_WORKING_DAY: {
        multiplier:
          settings?.normalWorkingDayMultiplier ??
          defaults.NORMAL_WORKING_DAY.multiplier,
        earningCode:
          settings?.normalWorkingDayEarningCode ??
          defaults.NORMAL_WORKING_DAY.earningCode,
      },
      REST_DAY: {
        multiplier:
          settings?.restDayOvertimeMultiplier ?? defaults.REST_DAY.multiplier,
        earningCode:
          settings?.restDayEarningCode ?? defaults.REST_DAY.earningCode,
      },
      PUBLIC_HOLIDAY: {
        multiplier:
          settings?.publicHolidayOvertimeMultiplier ??
          defaults.PUBLIC_HOLIDAY.multiplier,
        earningCode:
          settings?.publicHolidayEarningCode ??
          defaults.PUBLIC_HOLIDAY.earningCode,
      },
    };
    const selected = configured[overtimeType as keyof typeof configured];
    if (!selected || selected.multiplier.lte(0))
      fail(
        'OVERTIME_RATE_NOT_CONFIGURED',
        'Configure a positive overtime rate.',
      );

    return {
      employeeId: employee.id,
      departmentId: departmentId ?? null,
      requestDate,
      overtimeDate,
      overtimeType,
      startTime,
      endTime,
      totalMinutes,
      breakDurationMinutes,
      netMinutes,
      hourlyRateMultiplier: selected.multiplier,
      earningCode: selected.earningCode,
      description: description.trim(),
    };
  }

  private serialize(row: any) {
    return {
      ...row,
      requestDate: dateString(row.requestDate),
      overtimeDate: dateString(row.overtimeDate),
      hourlyRateMultiplier: Number(decimal(row.hourlyRateMultiplier)),
      submittedAt: row.submittedAt?.toISOString() ?? null,
    };
  }

  private include = {
    employee: {
      select: {
        id: true,
        employeeNo: true,
        name: true,
        managerId: true,
        manager: { select: { id: true, employeeNo: true, name: true } },
        department: { select: { id: true, code: true, name: true } },
        position: {
          select: { id: true, code: true, title: true, jobLevel: true },
        },
      },
    },
    department: { select: { id: true, code: true, name: true } },
    files: {
      where: { archived: false },
      select: {
        id: true,
        originalName: true,
        mimeType: true,
        size: true,
        scanStatus: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'asc' as const },
    },
  };

  async create(m: Membership, d: OvertimeDto) {
    return this.db.$transaction(
      async (tx) => {
        const values = await this.values(tx, m, d);
        const employee = await tx.employee.findFirst({
          where: {
            companyId: m.companyId,
            id: values.employeeId,
            active: true,
          },
          select: { id: true, managerId: true },
        });
        if (!employee)
          throw new NotFoundException('Active employee not found.');
        const approval = await this.approvalData(tx, m, employee);
        const data = await tx.overtimeRequest.create({
          data: { ...values, ...approval, companyId: m.companyId },
          include: this.include,
        });
        await audit(
          tx,
          m,
          approval.status === RequestStatus.APPROVED
            ? 'OVERTIME_AUTO_APPROVED'
            : 'OVERTIME_SUBMITTED',
          data.id,
          { status: approval.status, approvalStage: approval.approvalStage },
        );
        return { data: this.serialize(data) };
      },
      { isolationLevel: 'Serializable' },
    );
  }

  async edit(m: Membership, id: string, d: UpdateOvertimeDto) {
    void d;
    const row = await this.db.overtimeRequest.findUnique({
      where: { companyId_id: { companyId: m.companyId, id } },
    });
    if (!row) throw new NotFoundException();
    if (
      row.employeeId !== m.employeeId &&
      !privileged(m, ['OWNER', 'HR', 'FINANCE'])
    )
      throw new ForbiddenException();
    fail(
      'INVALID_STATE',
      'Overtime requests are submitted when they are created and cannot be edited.',
      409,
    );
  }

  async detail(m: Membership, id: string) {
    const data = await this.db.overtimeRequest.findUnique({
      where: { companyId_id: { companyId: m.companyId, id } },
      include: this.include,
    });
    if (!data) throw new NotFoundException();
    const visible =
      m.employeeId === data.employeeId ||
      privileged(m, ['OWNER', 'HR', 'FINANCE']) ||
      (!!m.employeeId && m.employeeId === data.employee.managerId);
    if (!visible) throw new NotFoundException();
    return { data: this.serialize(data) };
  }

  async list(
    m: Membership,
    q: OvertimeQueryDto,
    mode: 'own' | 'all' | 'pending',
  ) {
    if (mode === 'own') {
      const employee = await selfEmployee(this.db, m);
      q.employeeId = employee.id;
    }
    if (mode === 'all' && !privileged(m, ['OWNER', 'HR', 'FINANCE']))
      return paginated([], 0, q, {
        summary: { statusCounts: makeStatusCounts(OVERTIME_STATUS_VALUES) },
      });
    if (q.from && q.to && q.to < q.from)
      fail('INVALID_RANGE', 'End date precedes start date.', 400);

    let where: Prisma.OvertimeRequestWhereInput = { companyId: m.companyId };
    if (q.employeeId) where.employeeId = q.employeeId;
    if (mode === 'pending') {
      where = {
        ...where,
        status: 'PENDING',
        ...(privileged(m, ['OWNER'])
          ? {}
          : privileged(m, ['HR', 'FINANCE'])
            ? { approvalStage: 'HR' }
            : m.employeeId
              ? {
                  approvalStage: 'MANAGER',
                  employee: { managerId: m.employeeId },
                }
              : { id: '__none__' }),
      };
    }
    const statusWhere = where;
    const filters = {
      departmentId: q.departmentId,
      overtimeType: q.overtimeType,
      ...(q.search
        ? {
            OR: [
              {
                description: {
                  contains: q.search,
                  mode: 'insensitive' as const,
                },
              },
              {
                earningCode: {
                  contains: q.search,
                  mode: 'insensitive' as const,
                },
              },
              {
                employee: {
                  name: { contains: q.search, mode: 'insensitive' as const },
                },
              },
              {
                employee: {
                  employeeNo: {
                    contains: q.search,
                    mode: 'insensitive' as const,
                  },
                },
              },
            ],
          }
        : {}),
      ...(q.from || q.to
        ? {
            overtimeDate: {
              ...(q.from ? { gte: dateOnly(q.from) } : {}),
              ...(q.to ? { lte: dateOnly(q.to) } : {}),
            },
          }
        : {}),
    };
    where = {
      AND: [
        statusWhere,
        {
          status: q.status,
          ...filters,
        },
      ],
    };
    const [rows, total] = await this.db.$transaction([
      this.db.overtimeRequest.findMany({
        where,
        include: this.include,
        orderBy: [{ overtimeDate: 'desc' }, { createdAt: 'desc' }],
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
      this.db.overtimeRequest.count({ where }),
    ]);
    const statusCountValues = await Promise.all(
      OVERTIME_STATUS_VALUES.map((status) =>
        this.db.overtimeRequest.count({
          where: { AND: [statusWhere, { ...filters, status }] },
        }),
      ),
    );
    return paginated(
      rows.map((row) => this.serialize(row)),
      total,
      q,
      {
        summary: {
          statusCounts: makeStatusCounts(
            OVERTIME_STATUS_VALUES,
            statusCountValues,
          ),
        },
      },
    );
  }

  async submit(m: Membership, id: string) {
    const row = await this.db.overtimeRequest.findUnique({
      where: { companyId_id: { companyId: m.companyId, id } },
      include: this.include,
    });
    if (!row) throw new NotFoundException();
    if (
      row.employeeId !== m.employeeId &&
      !privileged(m, ['OWNER', 'HR', 'FINANCE'])
    )
      throw new ForbiddenException();
    if (!['PENDING', 'APPROVED'].includes(row.status))
      fail('INVALID_STATE', 'Only active overtime can be returned.', 409);
    return { data: this.serialize(row) };
  }

  async decide(m: Membership, id: string, d: DecisionDto) {
    decisionComment(d);
    return this.db.$transaction(
      async (tx) => {
        const row = await tx.overtimeRequest.findUnique({
          where: { companyId_id: { companyId: m.companyId, id } },
          include: { employee: true },
        });
        if (!row) throw new NotFoundException();
        const createdByActor = await tx.auditEvent.findFirst({
          where: {
            companyId: m.companyId,
            resourceId: id,
            actorId: m.userId,
            action: {
              in: ['OVERTIME_SUBMITTED', 'OVERTIME_AUTO_APPROVED'],
            },
          },
          select: { id: true },
        });
        if (createdByActor)
          throw new ForbiddenException(
            'You cannot approve an overtime request that you created.',
          );
        if (row.status !== 'PENDING')
          fail(
            'INVALID_STATE',
            `Overtime is already ${row.status}; only PENDING overtime can be approved or rejected.`,
            409,
          );
        if (!['MANAGER', 'HR'].includes(row.approvalStage ?? ''))
          fail(
            'INVALID_STATE',
            'Overtime is pending but has no approval stage; it cannot be decided.',
            409,
          );
        if (row.employeeId === m.employeeId)
          throw new ForbiddenException('You cannot approve your own overtime.');
        const allowed =
          row.approvalStage === 'HR'
            ? privileged(m, ['OWNER', 'HR', 'FINANCE'])
            : privileged(m, ['OWNER']) ||
              (!!m.employeeId && m.employeeId === row.employee.managerId) ||
              m.id === row.pendingApproverMembershipId;
        if (!allowed) throw new ForbiddenException();
        const status: RequestStatus =
          d.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';
        const data = await tx.overtimeRequest.update({
          where: { companyId_id: { companyId: m.companyId, id } },
          data: {
            status,
            approvalStage: null,
            pendingApproverMembershipId: null,
            decisionComment: d.comment?.trim() || null,
            decidedBy: m.userId,
            decidedAt: new Date(),
          },
          include: this.include,
        });
        await audit(tx, m, `OVERTIME_${d.decision}`, id);
        return { data: this.serialize(data) };
      },
      { isolationLevel: 'Serializable' },
    );
  }

  async cancel(m: Membership, id: string) {
    return this.db.$transaction(
      async (tx) => {
        const row = await tx.overtimeRequest.findUnique({
          where: { companyId_id: { companyId: m.companyId, id } },
        });
        if (!row) throw new NotFoundException();
        if (
          row.employeeId !== m.employeeId &&
          !privileged(m, ['OWNER', 'HR', 'FINANCE'])
        )
          throw new ForbiddenException();
        if (row.status !== 'PENDING')
          fail(
            'INVALID_STATE',
            'Only unapproved overtime can be cancelled.',
            409,
          );
        const data = await tx.overtimeRequest.update({
          where: { companyId_id: { companyId: m.companyId, id } },
          data: {
            status: 'CANCELLED',
            approvalStage: null,
            pendingApproverMembershipId: null,
          },
          include: this.include,
        });
        await audit(tx, m, 'OVERTIME_CANCELLED', id);
        return { data: this.serialize(data) };
      },
      { isolationLevel: 'Serializable' },
    );
  }
}
