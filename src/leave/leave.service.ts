import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  LeaveApproval,
  Membership,
  Prisma,
  RequestStatus,
} from '@prisma/client';
import { Database } from '../database.module';
import { Actor } from '../auth/access';
import { PermissionKey } from '../auth/permissions';
import { AccessService } from '../auth/access.service';
import {
  audit,
  dateOnly,
  dateString,
  decisionComment,
  DecisionDto,
  fail,
  localDate,
  selfEmployee,
} from '../common/domain';
import { paginated } from '../common/page.dto';
import {
  notifyApproversInTransaction,
  notifyEmployeeInTransaction,
} from '../notifications/notifications.service';
import {
  ACTIVE_STATUS_VALUES,
  LEAVE_STATUS_VALUES,
  makeStatusCounts,
} from '../common/status-summary';
import {
  GrantDto,
  LeaveDto,
  LeavePolicyQueryDto,
  LeavePolicyDto,
  LeaveBalanceQueryDto,
  LeaveOverviewQueryDto,
  UpdateLeavePolicyDto,
  LeaveAccrualDto,
  LeaveApplicationQueryDto,
} from './leave.dto';
import {
  leaveEntitlement,
  postEarnedEntitlement,
  leaveCycle,
  carryForwardDays,
  syncCompanyLeaveEntitlements,
} from './leave-accrual';
import { balanceEmployeeFields, balanceReader } from './leave-balance';
import { normalizeLeavePolicyCode } from './leave-policy-code';
import { NumberingService } from '../numbering/numbering.service';
const pending: RequestStatus[] = ['PENDING'];
const defaultPendingListStatuses: RequestStatus[] = ['PENDING'];
const decimalNumber = (value: Prisma.Decimal | null | undefined) =>
  value === null || value === undefined ? null : value.toNumber();
export function workingDates(
  start: Date,
  end: Date,
  days: number[],
  holidays: { startDate: Date; endDate: Date }[],
) {
  const result: string[] = [];
  for (let at = start.getTime(); at <= end.getTime(); at += 86400000) {
    const d = new Date(at);
    if (
      days.includes(d.getUTCDay()) &&
      !holidays.some((h) => h.startDate <= d && h.endDate >= d)
    )
      result.push(dateString(d));
  }
  return result;
}
export function workingDays(
  start: Date,
  end: Date,
  days: number[],
  holidays: { startDate: Date; endDate: Date }[],
) {
  return workingDates(start, end, days, holidays).length;
}
@Injectable()
export class LeaveService {
  constructor(
    private db: Database,
    private numbering: NumberingService = new NumberingService(),
    private access: AccessService = new AccessService(db),
  ) {}

  /** Own leave, or leave of employees that any of the permissions reaches. */
  private async reaches(
    actor: Actor,
    employeeId: string,
    permissions: readonly PermissionKey[],
    client: Prisma.TransactionClient | Database = this.db,
  ) {
    if (actor.employeeId === employeeId) return true;
    for (const permission of permissions)
      if (await this.access.canFor(actor, permission, employeeId, client))
        return true;
    return false;
  }

  private serializeRequest(row: any) {
    return {
      ...row,
      requestDate: row.requestDate ? dateString(row.requestDate) : null,
      startDate: row.startDate ? dateString(row.startDate) : null,
      endDate: row.endDate ? dateString(row.endDate) : null,
    };
  }
  private async unlocked(
    tx: Prisma.TransactionClient,
    row: { companyId: string; startDate: Date; endDate: Date },
  ) {
    const locked = await tx.payrollRun.count({
      where: {
        companyId: row.companyId,
        status: { not: 'DRAFT' },
        AND: [
          {
            OR: [
              { year: { gt: row.startDate.getUTCFullYear() } },
              {
                year: row.startDate.getUTCFullYear(),
                month: { gte: row.startDate.getUTCMonth() + 1 },
              },
            ],
          },
          {
            OR: [
              { year: { lt: row.endDate.getUTCFullYear() } },
              {
                year: row.endDate.getUTCFullYear(),
                month: { lte: row.endDate.getUTCMonth() + 1 },
              },
            ],
          },
        ],
      },
    });
    if (locked)
      fail(
        'PAYROLL_PERIOD_LOCKED',
        'Leave cannot change a calculated or finalized payroll month.',
        409,
      );
  }
  /** Applying for someone else needs leave.apply_on_behalf over them. */
  private async resolveApplicationEmployee(
    tx: Prisma.TransactionClient,
    m: Membership,
    actor: Actor,
    employeeIdentifier: string,
  ) {
    const employee = await tx.employee.findFirst({
      where: {
        companyId: m.companyId,
        active: true,
        OR: [{ id: employeeIdentifier }, { employeeNo: employeeIdentifier }],
      },
      include: {
        department: { select: { code: true } },
        position: { select: { code: true } },
      },
    });
    if (!employee) throw new NotFoundException('Active employee not found.');
    if (
      employee.id !== actor.employeeId &&
      !(await this.access.canFor(
        actor,
        'leave.apply_on_behalf',
        employee.id,
        tx,
      ))
    )
      throw new NotFoundException('Active employee not found.');
    return employee;
  }
  private async event(
    tx: Prisma.TransactionClient,
    m: Membership,
    id: string,
    action: string,
    status: RequestStatus,
    comment?: string,
  ) {
    await tx.leaveEvent.create({
      data: {
        companyId: m.companyId,
        requestId: id,
        actorId: m.userId,
        action,
        status,
        comment,
      },
    });
    await audit(tx, m, action, id);
    if (action === 'LEAVE_APPROVE' || action === 'LEAVE_REJECT') {
      const request = await tx.leaveRequest.findUnique({
        where: { companyId_id: { companyId: m.companyId, id } },
        select: { employeeId: true },
      });
      if (request)
        await notifyEmployeeInTransaction(tx, {
          companyId: m.companyId,
          employeeId: request.employeeId,
          kind: 'LEAVE_DECISION',
          title: status === 'APPROVED' ? 'Leave approved' : 'Leave updated',
          message:
            status === 'APPROVED'
              ? 'Your leave application was approved.'
              : status === 'REJECTED'
                ? 'Your leave application was rejected.'
                : 'Your leave application was updated.',
          dedupeKey: `LEAVE_DECISION:${id}:${status}`,
          sourceType: 'LEAVE_REQUEST',
          sourceId: id,
          settingKey: 'leaveApplications',
          payload: { requestId: id, status },
        });
    }
  }
  async detail(m: Membership, actor: Actor, id: string) {
    const data = await this.db.leaveRequest.findUnique({
      where: { companyId_id: { companyId: m.companyId, id } },
      include: {
        employee: {
          select: {
            id: true,
            employeeNo: true,
            name: true,
            department: { select: { id: true, code: true, name: true } },
            position: {
              select: { id: true, code: true, title: true, jobLevel: true },
            },
          },
        },
        policy: true,
        events: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
        files: {
          where: { archived: false },
          select: { originalName: true },
        },
      },
    });
    if (
      !data ||
      !(await this.reaches(actor, data.employeeId, [
        'leave.view',
        'leave.approve',
      ]))
    )
      throw new NotFoundException();
    return { data: this.serializeRequest(data) };
  }
  async edit(m: Membership, id: string, d: LeaveDto) {
    void d;
    const row = await this.db.leaveRequest.findUnique({
      where: { companyId_id: { companyId: m.companyId, id } },
    });
    if (!row) throw new NotFoundException();
    if (row.employeeId !== (await selfEmployee(this.db, m)).id)
      throw new ForbiddenException();
    fail(
      'INVALID_STATE',
      'Leave applications are submitted when they are created and cannot be edited.',
      409,
    );
  }
  async policies(m: Membership, q: LeavePolicyQueryDto) {
    const search = q.search?.trim();
    const active = q.active;
    const baseWhere = {
      companyId: m.companyId,
      ...(q.paid !== undefined ? { paid: q.paid } : {}),
      ...(q.approval ? { approval: q.approval } : {}),
      ...(search
        ? {
            OR: [
              { code: { contains: search, mode: 'insensitive' as const } },
              { name: { contains: search, mode: 'insensitive' as const } },
              {
                description: {
                  contains: search,
                  mode: 'insensitive' as const,
                },
              },
            ],
          }
        : {}),
    };
    const where = {
      ...baseWhere,
      ...(active !== undefined ? { active } : {}),
    };
    const [data, total] = await this.db.$transaction([
      this.db.leavePolicy.findMany({
        where,
        orderBy: { code: 'asc' },
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
      this.db.leavePolicy.count({ where }),
    ]);
    const statusCountValues = await Promise.all(
      ACTIVE_STATUS_VALUES.map((status) =>
        this.db.leavePolicy.count({
          where: { ...baseWhere, active: status === 'ACTIVE' },
        }),
      ),
    );
    return paginated(
      data.map((row) => this.policyView(row)),
      total,
      q,
      {
        summary: {
          statusCounts: makeStatusCounts(
            ACTIVE_STATUS_VALUES,
            statusCountValues,
          ),
        },
      },
    );
  }
  async policy(m: Membership, id: string) {
    const data = await this.db.leavePolicy.findUnique({
      where: { companyId_id: { companyId: m.companyId, id } },
    });
    if (!data) throw new NotFoundException();
    return { data: this.policyView(data) };
  }

  private policyValues(d: UpdateLeavePolicyDto) {
    const {
      code,
      effectiveFrom,
      effectiveTo,
      serviceEntitlementTiers,
      defaultEntitlement,
      maximumCarryForward,
      active,
      leaveType,
      approvalOverflow,
      minimumAdvanceNotice,
      approval,
      noticeDays,
      paid,
      ...rest
    } = d;
    return {
      ...rest,
      ...(code !== undefined ? { code: normalizeLeavePolicyCode(code) } : {}),
      ...(paid !== undefined || leaveType !== undefined
        ? { paid: leaveType ? leaveType === 'PAID' : paid }
        : {}),
      ...(approval !== undefined || approvalOverflow !== undefined
        ? { approval: approval ?? approvalOverflow }
        : {}),
      ...(noticeDays !== undefined || minimumAdvanceNotice !== undefined
        ? { noticeDays: minimumAdvanceNotice ?? noticeDays }
        : {}),
      ...(active !== undefined ? { active } : {}),
      ...(serviceEntitlementTiers !== undefined
        ? {
            serviceEntitlementTiers: serviceEntitlementTiers.map((tier) => ({
              serviceFrom: tier.serviceFrom ?? null,
              serviceTo: tier.serviceTo ?? null,
              daysPerYear: tier.daysPerYear ?? null,
            })),
          }
        : {}),
      ...(defaultEntitlement !== undefined
        ? {
            defaultEntitlement:
              defaultEntitlement === null
                ? null
                : new Prisma.Decimal(defaultEntitlement),
          }
        : {}),
      ...(maximumCarryForward !== undefined
        ? {
            maximumCarryForward:
              maximumCarryForward === null
                ? null
                : new Prisma.Decimal(maximumCarryForward),
          }
        : {}),
      ...(effectiveFrom !== undefined
        ? { effectiveFrom: dateOnly(effectiveFrom) }
        : {}),
      ...(effectiveTo !== undefined
        ? { effectiveTo: effectiveTo ? dateOnly(effectiveTo) : null }
        : {}),
    };
  }

  async updatePolicy(m: Membership, id: string, d: UpdateLeavePolicyDto) {
    const existing = await this.db.leavePolicy.findUnique({
      where: { companyId_id: { companyId: m.companyId, id } },
    });
    if (!existing) throw new NotFoundException();
    const effectiveFrom = d.effectiveFrom ?? dateString(existing.effectiveFrom);
    const effectiveTo =
      d.effectiveTo !== undefined
        ? d.effectiveTo
        : existing.effectiveTo
          ? dateString(existing.effectiveTo)
          : undefined;
    if (effectiveTo && effectiveTo < effectiveFrom)
      fail('INVALID_DATES', 'Policy end precedes start.');
    return this.db.$transaction(async (tx) => {
      if (d.code !== undefined) {
        const code = normalizeLeavePolicyCode(d.code);
        if (!code) fail('INVALID_POLICY_CODE', 'Policy code cannot be blank.');
        const duplicate = await tx.leavePolicy.findFirst({
          where: {
            companyId: m.companyId,
            id: { not: id },
            code: { equals: code, mode: 'insensitive' },
          },
          select: { id: true },
        });
        if (duplicate)
          throw new ConflictException('Leave policy code already exists.');
      }
      const data = await tx.leavePolicy.update({
        where: { companyId_id: { companyId: m.companyId, id } },
        data: this.policyValues(d),
      });
      await audit(tx, m, 'LEAVE_POLICY_UPDATED', id);
      await syncCompanyLeaveEntitlements(
        tx,
        m.companyId,
        new Date().getUTCFullYear(),
      );
      return { data: this.policyView(data) };
    });
  }

  async deactivatePolicy(m: Membership, id: string) {
    return this.db.$transaction(async (tx) => {
      const existing = await tx.leavePolicy.findUnique({
        where: { companyId_id: { companyId: m.companyId, id } },
      });
      if (!existing) throw new NotFoundException();
      const active = !existing.active;
      const data = await tx.leavePolicy.update({
        where: { companyId_id: { companyId: m.companyId, id } },
        data: { active },
      });
      await audit(
        tx,
        m,
        active ? 'LEAVE_POLICY_ACTIVATED' : 'LEAVE_POLICY_DEACTIVATED',
        id,
      );
      await syncCompanyLeaveEntitlements(
        tx,
        m.companyId,
        new Date().getUTCFullYear(),
      );
      return { data: this.policyView(data) };
    });
  }
  async createPolicy(m: Membership, d: LeavePolicyDto) {
    if (d.effectiveTo && d.effectiveTo < d.effectiveFrom)
      fail('INVALID_DATES', 'Policy end precedes start.');
    const code = normalizeLeavePolicyCode(d.code);
    if (!code) fail('INVALID_POLICY_CODE', 'Policy code cannot be blank.');
    return this.db.$transaction(async (tx) => {
      const duplicate = await tx.leavePolicy.findFirst({
        where: {
          companyId: m.companyId,
          code: { equals: code, mode: 'insensitive' },
        },
        select: { id: true },
      });
      if (duplicate)
        throw new ConflictException('Leave policy code already exists.');
      const paid = d.leaveType ? d.leaveType === 'PAID' : d.paid;
      const approval = d.approval ?? d.approvalOverflow;
      const noticeDays = d.minimumAdvanceNotice ?? d.noticeDays;
      const data = await tx.leavePolicy.create({
        data: {
          companyId: m.companyId,
          code,
          name: d.name,
          active: d.active ?? true,
          ...(d.description !== undefined
            ? { description: d.description }
            : {}),
          paid,
          ...(d.entitlementUnit !== undefined
            ? { entitlementUnit: d.entitlementUnit }
            : {}),
          ...(d.entitlementCalculationMethod !== undefined
            ? { entitlementCalculationMethod: d.entitlementCalculationMethod }
            : {}),
          ...(d.serviceEntitlementTiers !== undefined
            ? {
                serviceEntitlementTiers: d.serviceEntitlementTiers.map(
                  (tier) => ({
                    serviceFrom: tier.serviceFrom ?? null,
                    serviceTo: tier.serviceTo ?? null,
                    daysPerYear: tier.daysPerYear ?? null,
                  }),
                ),
              }
            : {}),
          ...(d.entitlementGrantMethod !== undefined
            ? { entitlementGrantMethod: d.entitlementGrantMethod }
            : {}),
          ...(d.eligibility !== undefined
            ? { eligibility: d.eligibility }
            : {}),
          ...(d.leaveYear !== undefined ? { leaveYear: d.leaveYear } : {}),
          ...(d.carryForwardPolicy !== undefined
            ? { carryForwardPolicy: d.carryForwardPolicy }
            : {}),
          ...(d.requireSupportingDocuments !== undefined
            ? { requireSupportingDocuments: d.requireSupportingDocuments }
            : {}),
          ...(d.allowEmployeeSpecificSettings !== undefined
            ? { allowEmployeeSpecificSettings: d.allowEmployeeSpecificSettings }
            : {}),
          allowHalfDay: d.allowHalfDay,
          noticeDays,
          approval,
          effectiveFrom: dateOnly(d.effectiveFrom),
          effectiveTo: d.effectiveTo ? dateOnly(d.effectiveTo) : null,
          ...(d.defaultEntitlement !== undefined
            ? {
                defaultEntitlement:
                  d.defaultEntitlement === null
                    ? null
                    : new Prisma.Decimal(d.defaultEntitlement),
              }
            : {}),
          ...(d.maximumCarryForward !== undefined
            ? {
                maximumCarryForward:
                  d.maximumCarryForward === null
                    ? null
                    : new Prisma.Decimal(d.maximumCarryForward),
              }
            : {}),
        },
      });
      await audit(tx, m, 'LEAVE_POLICY_CREATED', data.id);
      await syncCompanyLeaveEntitlements(
        tx,
        m.companyId,
        new Date().getUTCFullYear(),
      );
      return { data: this.policyView(data) };
    });
  }

  private policyView<
    T extends {
      code: string;
      active: boolean;
      paid: boolean;
      noticeDays: number;
      approval: LeaveApproval;
      defaultEntitlement: Prisma.Decimal | null;
      maximumCarryForward: Prisma.Decimal | null;
    },
  >(data: T) {
    return {
      ...data,
      code: normalizeLeavePolicyCode(data.code),
      defaultEntitlement: decimalNumber(data.defaultEntitlement),
      maximumCarryForward: decimalNumber(data.maximumCarryForward),
      leaveType: data.paid ? 'PAID' : 'UNPAID',
      minimumAdvanceNotice: data.noticeDays,
      approvalOverflow: data.approval,
    };
  }
  /** Adjusts a balance; leave.entitlement.manage must reach the employee. */
  async grant(m: Membership, actor: Actor, d: GrantDto) {
    return this.db.$transaction(
      async (tx) => {
        const employee = (await this.access.canFor(
          actor,
          'leave.entitlement.manage',
          d.employeeId,
          tx,
        ))
          ? await tx.employee.findUnique({
              where: {
                companyId_id: { companyId: m.companyId, id: d.employeeId },
              },
            })
          : null;
        const policy = await tx.leavePolicy.findUnique({
          where: { companyId_id: { companyId: m.companyId, id: d.policyId } },
        });
        if (!employee || !policy) throw new NotFoundException();
        const key = 'grant:' + d.idempotencyKey;
        const old = await tx.leaveLedger.findUnique({
          where: {
            companyId_idempotencyKey: {
              companyId: m.companyId,
              idempotencyKey: key,
            },
          },
        });
        if (old) {
          if (
            old.employeeId !== d.employeeId ||
            old.policyId !== d.policyId ||
            old.year !== d.year ||
            !old.days.equals(d.days)
          )
            fail(
              'IDEMPOTENCY_CONFLICT',
              'Key was used for another grant.',
              409,
            );
          return { data: old };
        }
        if (!d.reason.trim() || new Prisma.Decimal(d.days).isZero())
          fail(
            'INVALID_ADJUSTMENT',
            'Provide a reason and a non-zero adjustment.',
            400,
          );
        if (new Prisma.Decimal(d.days).isNegative())
          await this.available(tx, {
            companyId: m.companyId,
            employeeId: d.employeeId,
            policyId: d.policyId,
            startDate: new Date(Date.UTC(d.year, 11, 31)),
            id: '00000000-0000-0000-0000-000000000000',
            days: new Prisma.Decimal(d.days).negated(),
          });
        const data = await tx.leaveLedger.create({
          data: {
            companyId: m.companyId,
            employeeId: d.employeeId,
            policyId: d.policyId,
            year: d.year,
            days: d.days,
            kind: 'ADJUSTMENT',
            reason: d.reason,
            idempotencyKey: key,
          },
        });
        await audit(tx, m, 'LEAVE_BALANCE_ADJUSTED', data.id);
        return { data };
      },
      { isolationLevel: 'Serializable' },
    );
  }

  /**
   * Posts earned entitlement and carry-forward for the employees the caller's
   * leave.entitlement.manage reaches. Postings are idempotent, so runs by
   * people with different scopes never double-count.
   */
  async accrue(m: Membership, actor: Actor, d: LeaveAccrualDto) {
    const start = new Date(Date.UTC(d.year, 0, 1));
    const end = new Date(Date.UTC(d.year + 1, 11, 31));
    return this.db.$transaction(
      async (tx) => {
        const reach = await this.access.employeeWhere(
          actor,
          'leave.entitlement.manage',
          tx,
        );
        const [policies, employees] = await Promise.all([
          tx.leavePolicy.findMany({
            where: {
              companyId: m.companyId,
              active: true,
              effectiveFrom: { lte: end },
              OR: [{ effectiveTo: null }, { effectiveTo: { gte: start } }],
            },
            orderBy: { code: 'asc' },
          }),
          tx.employee.findMany({
            where: {
              companyId: m.companyId,
              AND: [reach],
              joinedDate: { lte: end },
              OR: [
                { resignationDate: null },
                { resignationDate: { gte: start } },
              ],
            },
            select: {
              ...balanceEmployeeFields,
            },
          }),
        ]);
        const created: {
          employeeId: string;
          policyId: string;
          kind: string;
          days: string;
        }[] = [];
        const company = await tx.company.findUniqueOrThrow({
          where: { id: m.companyId },
        });
        const today = dateOnly(localDate(new Date(), company.timezone));
        const reference = new Date(Date.UTC(d.year, 11, 31));
        const priorBalance = await balanceReader(
          tx,
          m.companyId,
          employees.map((e) => e.id),
          policies.map((p) => p.id),
          new Date(Date.UTC(d.year - 1, 11, 31)),
          today,
          company,
        );
        let skipped = 0;
        for (const employee of employees) {
          for (const policy of policies) {
            const cycle = leaveCycle(
              policy,
              employee,
              reference,
              company.financialYearStartMonth,
            );
            if (today < cycle.start) continue;
            const amount = leaveEntitlement(
              policy,
              employee,
              cycle,
              today,
            ).earned;
            const posting = await postEarnedEntitlement(
              tx,
              m.companyId,
              employee.id,
              policy,
              d.year,
              amount,
            );
            if (posting) created.push({ employeeId: employee.id, ...posting });
            else if (!amount.isZero()) skipped++;
            const carry = carryForwardDays(
              policy,
              new Prisma.Decimal(priorBalance(employee, policy).balance),
            );
            if (carry.isZero()) continue;
            const entry = {
              kind: 'CARRY_FORWARD',
              days: carry,
              idempotencyKey: `carry-forward:${d.year}:${employee.id}:${policy.id}`,
              reason: `Carry-forward from leave year ${d.year - 1}`,
            };
            const existing = await tx.leaveLedger.findUnique({
              where: {
                companyId_idempotencyKey: {
                  companyId: m.companyId,
                  idempotencyKey: entry.idempotencyKey,
                },
              },
            });
            if (existing) {
              skipped += 1;
              continue;
            }
            await tx.leaveLedger.create({
              data: {
                companyId: m.companyId,
                employeeId: employee.id,
                policyId: policy.id,
                year: d.year,
                days: entry.days,
                kind: entry.kind,
                reason: entry.reason,
                idempotencyKey: entry.idempotencyKey,
              },
            });
            created.push({
              employeeId: employee.id,
              policyId: policy.id,
              kind: entry.kind,
              days: entry.days.toFixed(2),
            });
          }
        }
        await audit(tx, m, 'LEAVE_ACCRUAL_RUN', `leave-accrual:${d.year}`, {
          year: d.year,
          createdCount: created.length,
          skippedCount: skipped,
        });
        return {
          data: {
            year: d.year,
            createdCount: created.length,
            skippedCount: skipped,
            entries: created,
          },
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }
  async balance(
    m: Membership,
    actor: Actor,
    q: LeaveBalanceQueryDto = {},
    employeeId?: string,
  ) {
    if (
      employeeId &&
      !(await this.reaches(actor, employeeId, ['leave.view', 'leave.approve']))
    )
      throw new NotFoundException();
    return this.db.$transaction(
      async (tx) => {
        const e = employeeId
          ? await tx.employee.findUnique({
              where: {
                companyId_id: { companyId: m.companyId, id: employeeId },
              },
            })
          : await selfEmployee(tx, m);
        if (!e) throw new NotFoundException();
        const company = await tx.company.findUniqueOrThrow({
          where: { id: m.companyId },
        });
        const year =
          q.year ?? Number(localDate(new Date(), company.timezone).slice(0, 4));
        const start = new Date(Date.UTC(year, 0, 1)),
          next = new Date(Date.UTC(year + 1, 0, 1));
        const selectedPolicyCodes = Array.isArray(e.leavePolicyCodes)
          ? e.leavePolicyCodes
              .filter((code): code is string => typeof code === 'string')
              .map((code) => code.trim().toUpperCase())
              .filter(Boolean)
          : null;
        const policies = await tx.leavePolicy.findMany({
          where: {
            companyId: m.companyId,
            AND: [
              selectedPolicyCodes === null
                ? {}
                : selectedPolicyCodes.length
                  ? {
                      OR: selectedPolicyCodes.map((code) => ({
                        code: { equals: code, mode: 'insensitive' as const },
                      })),
                    }
                  : { code: { in: [] } },
              {
                OR: [
                  {
                    active: true,
                    effectiveFrom: { lt: next },
                    OR: [
                      { effectiveTo: null },
                      { effectiveTo: { gte: start } },
                    ],
                  },
                  { ledger: { some: { employeeId: e.id, year } } },
                  {
                    requests: {
                      some: {
                        employeeId: e.id,
                        startDate: { gte: start, lt: next },
                        status: { in: pending },
                      },
                    },
                  },
                ],
              },
            ],
          },
          orderBy: { code: 'asc' },
          take: 1001,
        });
        if (policies.length > 1000)
          fail(
            'TOO_MANY_POLICIES',
            'Balance view supports up to 1000 policies.',
          );
        const today = dateOnly(localDate(new Date(), company.timezone));
        const reference =
          year === today.getUTCFullYear()
            ? today
            : new Date(Date.UTC(year, 11, 31));
        const readBalance = await balanceReader(
          tx,
          m.companyId,
          [e.id],
          policies.map((p) => p.id),
          reference,
          reference < today ? reference : today,
          company,
        );
        const uniquePolicies = policies.filter((policy, index, all) => {
          const code = normalizeLeavePolicyCode(policy.code);
          return (
            all.findIndex(
              (candidate) => normalizeLeavePolicyCode(candidate.code) === code,
            ) === index
          );
        });
        return {
          data: uniquePolicies.map((policy) => {
            return {
              policyId: policy.id,
              code: normalizeLeavePolicyCode(policy.code),
              name: policy.name,
              year,
              paid: policy.paid,
              active: policy.active,
              ...readBalance(e, policy),
            };
          }),
          meta: { year, employeeId: e.id },
        };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }
  async overview(m: Membership, actor: Actor, q: LeaveOverviewQueryDto) {
    const scope = await this.access.employeeWhere(actor, 'leave.view');
    const company = await this.db.company.findUniqueOrThrow({
      where: { id: m.companyId },
      select: { timezone: true, financialYearStartMonth: true },
    });
    const today = localDate(new Date(), company.timezone);
    const currentYear = Number(today.slice(0, 4));
    const currentMonth = Number(today.slice(5, 7));
    const year = q.year ?? currentYear;
    const month = q.month ?? (year === currentYear ? currentMonth : 12);
    const yearStart = new Date(Date.UTC(year, 0, 1));
    const periodEnd = new Date(Date.UTC(year, month, 1));
    const reference = new Date(periodEnd.getTime() - 86_400_000);
    const asAt = reference < dateOnly(today) ? reference : dateOnly(today);
    const search = q.search?.trim();
    const employeeWhere: Prisma.EmployeeWhereInput = {
      AND: [scope],
      companyId: m.companyId,
      active: q.active ?? true,
      ...(q.departmentId ? { departmentId: q.departmentId } : {}),
      ...(search
        ? {
            OR: [
              { employeeNo: { contains: search, mode: 'insensitive' } },
              { name: { contains: search, mode: 'insensitive' } },
              { email: { contains: search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };
    const [employees, total, policies] = await this.db.$transaction([
      this.db.employee.findMany({
        where: employeeWhere,
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
        select: {
          ...balanceEmployeeFields,
          employeeNo: true,
          name: true,
          department: { select: { id: true, name: true } },
        },
      }),
      this.db.employee.count({ where: employeeWhere }),
      this.db.leavePolicy.findMany({
        where: {
          companyId: m.companyId,
          active: true,
          effectiveFrom: { lt: new Date(Date.UTC(year + 2, 0, 1)) },
          OR: [
            { effectiveTo: null },
            { effectiveTo: { gte: new Date(Date.UTC(year - 1, 0, 1)) } },
          ],
        },
        orderBy: { code: 'asc' },
      }),
    ]);
    const employeeIds = employees.map((employee) => employee.id);
    const [readBalance, statusRows] = await Promise.all([
      balanceReader(
        this.db,
        m.companyId,
        employeeIds,
        policies.map((p) => p.id),
        year === currentYear && month === currentMonth ? asAt : reference,
        asAt,
        company,
      ),
      this.db.leaveRequest.groupBy({
        by: ['status'],
        where: {
          companyId: m.companyId,
          employee: employeeWhere,
          startDate: { gte: yearStart, lt: periodEnd },
        },
        _count: { _all: true },
      }),
    ]);
    const statusCounts = makeStatusCounts(
      LEAVE_STATUS_VALUES,
      LEAVE_STATUS_VALUES.map(
        (status) =>
          statusRows.find((row) => row.status === status)?._count._all ?? 0,
      ),
    );
    const policyMeta = policies.map((policy) => ({
      id: policy.id,
      code: normalizeLeavePolicyCode(policy.code),
      name: policy.name,
      paid: policy.paid,
      active: policy.active,
    }));
    const data = employees.map((employee) => {
      const selectedCodes = Array.isArray(employee.leavePolicyCodes)
        ? new Set(
            employee.leavePolicyCodes
              .filter((code): code is string => typeof code === 'string')
              .map((code) => code.trim().toUpperCase())
              .filter(Boolean),
          )
        : null;
      const balances: Record<
        string,
        Record<string, unknown>
      > = Object.fromEntries(
        policies.map((policy) => {
          const assigned =
            selectedCodes === null ||
            selectedCodes.has(policy.code.toUpperCase());
          return [
            normalizeLeavePolicyCode(policy.code),
            {
              policyId: policy.id,
              code: normalizeLeavePolicyCode(policy.code),
              name: policy.name,
              year,
              paid: policy.paid,
              active: policy.active,
              assigned,
              ...(assigned
                ? readBalance(employee, policy)
                : {
                    entitled: 0,
                    taken: 0,
                    balance: 0,
                    reserved: 0,
                    futureEntitlement:
                      policy.entitlementGrantMethod === 'MANUAL' ? null : 0,
                    available: policy.paid ? 0 : null,
                  }),
            },
          ] as const;
        }),
      ) as Record<string, Record<string, unknown>>;
      return {
        id: employee.id,
        employeeNo: employee.employeeNo,
        name: employee.name,
        active: employee.active,
        department: employee.department,
        balances,
      };
    });
    return paginated(data, total, q, {
      year,
      month,
      asAt: dateString(asAt),
      policies: policyMeta,
      summary: { statusCounts },
    });
  }
  async eligibility(
    tx: Prisma.TransactionClient,
    m: Membership,
    actor: Actor,
    d: LeaveDto,
    targetEmployeeId?: string,
  ) {
    if (!d.reason.trim())
      fail('REASON_REQUIRED', 'Provide a reason for leave.', 400);
    const employee = targetEmployeeId
      ? await this.resolveApplicationEmployee(tx, m, actor, targetEmployeeId)
      : await selfEmployee(tx, m);
    if (
      employee.id === actor.employeeId &&
      !(await this.access.canFor(actor, 'leave.apply', employee.id, tx))
    )
      fail('PERMISSION_DENIED', 'You cannot apply for leave.', 403);
    const policy = await tx.leavePolicy.findFirst({
      where: { id: d.policyId, companyId: m.companyId, active: true },
    });
    if (!policy) throw new NotFoundException('Leave policy not found.');
    if (
      Array.isArray(employee.leavePolicyCodes) &&
      !employee.leavePolicyCodes.some(
        (code) => code.trim().toUpperCase() === policy.code.toUpperCase(),
      )
    )
      fail(
        'LEAVE_POLICY_NOT_ASSIGNED',
        'This leave policy is not assigned to the employee.',
      );
    const start = dateOnly(d.startDate),
      end = dateOnly(d.endDate);
    if (end < start || start.getUTCFullYear() !== end.getUTCFullYear())
      fail('INVALID_DATES', 'Use ordered dates within one calendar year.');
    if (
      start < employee.joinedDate ||
      (employee.resignationDate && end > employee.resignationDate) ||
      start < policy.effectiveFrom ||
      (policy.effectiveTo && end > policy.effectiveTo)
    )
      fail(
        'LEAVE_INELIGIBLE',
        'Dates are outside employment or policy eligibility.',
      );
    const company = await tx.company.findUniqueOrThrow({
      where: { id: m.companyId },
    });
    const cycle = leaveCycle(
      policy,
      employee,
      start,
      company.financialYearStartMonth,
    );
    if (end > cycle.end)
      fail('INVALID_DATES', 'Split leave across the policy year boundary.');
    const today = dateOnly(localDate(new Date(), company.timezone));
    if (start.getTime() < today.getTime() + policy.noticeDays * 86400000)
      fail('LEAVE_NOTICE_REQUIRED', 'Minimum advance notice has not been met.');
    if (!employee.scheduleId)
      fail(
        'SCHEDULE_REQUIRED',
        'Assign a work schedule before applying for leave.',
      );
    const schedule = await tx.workSchedule.findFirst({
      where: { id: employee.scheduleId, companyId: m.companyId, active: true },
    });
    if (
      !schedule ||
      start < schedule.effectiveFrom ||
      (schedule.effectiveTo && end > schedule.effectiveTo)
    )
      fail('SCHEDULE_REQUIRED', 'No schedule covers these dates.');
    const location = employee.locationId
      ? await tx.workLocation.findFirst({
          where: { id: employee.locationId, companyId: m.companyId },
        })
      : null;
    const holidays = await tx.publicHoliday.findMany({
      where: {
        companyId: m.companyId,
        active: true,
        startDate: { lte: end },
        endDate: { gte: start },
      },
    });
    const dates = workingDates(
      start,
      end,
      schedule.workingDays,
      holidays.filter(
        (h) =>
          !(h.regions?.length ? h.regions : h.states).length ||
          (location &&
            (h.regions?.length ? h.regions : h.states).includes(
              location.state,
            )),
      ),
    );
    const days = dates.length;
    if (!days)
      fail('NO_WORKING_DAYS', 'The selected range has no working days.');
    if (
      d.halfDay &&
      (!policy.allowHalfDay || d.startDate !== d.endDate || days !== 1)
    )
      fail(
        'HALF_DAY_NOT_ALLOWED',
        'Half day requires one working date and a policy that allows it.',
      );
    const requestDate = d.requestDate ? dateOnly(d.requestDate) : today;
    if (requestDate > today)
      fail('INVALID_REQUEST_DATE', 'Request date cannot be in the future.');
    return {
      employee,
      policy,
      start,
      end,
      requestDate,
      days,
      daySnapshot: {
        version: 1,
        scheduleId: schedule.id,
        workingDays: [...schedule.workingDays],
        locationId: employee.locationId,
        state: location?.state ?? null,
        dates: dates.map((date) => ({ date, days: d.halfDay ? '0.5' : '1' })),
      },
    };
  }
  /**
   * Applies for leave. It is approved at once when the policy needs no
   * approval, or when the applicant holds leave.skip_approval for this employee (and
   * it is not their own); otherwise everyone whose leave.approve reaches the
   * employee is notified. MANAGER, MANAGER_HR and HR_ONLY policies all mean
   * "approval required" until configurable chains arrive.
   */
  async create(m: Membership, actor: Actor, d: LeaveDto) {
    return this.db.$transaction(
      async (tx) => {
        const { employee, policy, start, end, requestDate, days, daySnapshot } =
          await this.eligibility(tx, m, actor, d, d.employeeId);
        await this.unlocked(tx, {
          companyId: m.companyId,
          startDate: start,
          endDate: end,
        });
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
        const autoApprove =
          policy.approval !== 'NO_APPROVAL' &&
          employee.id !== actor.employeeId &&
          (await this.access.canFor(
            actor,
            'leave.skip_approval',
            employee.id,
            tx,
          ));
        const submittedAt = new Date();
        const status: RequestStatus =
          policy.approval === 'NO_APPROVAL' || autoApprove
            ? 'APPROVED'
            : 'PENDING';
        const [department, position] = await Promise.all([
          employee.departmentId
            ? tx.department.findUnique({
                where: {
                  companyId_id: {
                    companyId: m.companyId,
                    id: employee.departmentId,
                  },
                },
                select: { code: true },
              })
            : null,
          employee.positionId
            ? tx.position.findUnique({
                where: {
                  companyId_id: {
                    companyId: m.companyId,
                    id: employee.positionId,
                  },
                },
                select: { code: true },
              })
            : null,
        ]);
        const payrollSettings = await tx.payrollSettings.findUnique({
          where: { companyId: m.companyId },
          select: { leaveNumberFormat: true },
        });
        const reference = await this.numbering.generate({
          tx,
          companyId: m.companyId,
          counterType: 'LEAVE',
          scopeKey: policy.id,
          format:
            payrollSettings?.leaveNumberFormat ??
            '{LEAVE_CODE}-{YYYY}-{NUMBERING}',
          tokens: {
            LEAVE_CODE: normalizeLeavePolicyCode(policy.code),
            YYYY: start.getUTCFullYear(),
            MM: String(start.getUTCMonth() + 1).padStart(2, '0'),
            EMPLOYEE_ID: employee.employeeNo,
            EMPLOYEE_NO: employee.employeeNo,
            DEPARTMENT_CODE: department?.code ?? '',
            POSITION_CODE: position?.code ?? '',
          },
        });
        const data = await tx.leaveRequest.create({
          data: {
            companyId: m.companyId,
            employeeId: employee.id,
            policyId: policy.id,
            requestDate,
            startDate: start,
            endDate: end,
            halfDay: d.halfDay,
            days: d.halfDay ? '0.50' : String(days),
            reason: d.reason,
            reference,
            managerId: manager?.id ?? null,
            approval: policy.approval,
            paid: policy.paid,
            status,
            daySnapshot,
            approvalStage: null,
            pendingApproverMembershipId: null,
            submittedAt,
            decisionComment: autoApprove
              ? 'Auto-approved: submitted by someone who may skip leave approval for this employee.'
              : null,
            decidedBy: autoApprove ? m.userId : null,
            decidedAt: autoApprove ? submittedAt : null,
          },
        });
        const overlap = await tx.leaveRequest.findFirst({
          where: {
            companyId: m.companyId,
            employeeId: data.employeeId,
            id: { not: data.id },
            status: { in: ['PENDING', 'APPROVED'] },
            startDate: { lte: data.endDate },
            endDate: { gte: data.startDate },
          },
        });
        if (overlap)
          fail(
            'LEAVE_OVERLAP',
            'Another application already covers these dates.',
            409,
          );
        if (data.paid) await this.available(tx, data);
        if (status === 'APPROVED' && data.paid) await this.consume(tx, data);
        await this.event(tx, m, data.id, 'LEAVE_SUBMITTED', status);
        if (status === 'PENDING') {
          const approvers = await this.access.holders(
            m.companyId,
            'leave.approve',
            employee,
            tx,
          );
          await notifyApproversInTransaction(tx, {
            companyId: m.companyId,
            userIds: approvers.map((approver) => approver.userId),
            kind: 'LEAVE_APPROVAL_REQUIRED',
            title: 'Leave approval required',
            message: 'A leave application is waiting for your review.',
            dedupeKey: `LEAVE_APPROVAL_REQUIRED:${data.id}`,
            sourceType: 'LEAVE_REQUEST',
            sourceId: data.id,
            payload: { status, requestId: data.id },
            settingKey: 'leaveApplications',
          });
        }
        return { data };
      },
      { isolationLevel: 'Serializable' },
    );
  }
  /** Own applications, one employee's (needs leave.view over them), or all that leave.view reaches. */
  async list(
    m: Membership,
    actor: Actor,
    q: LeaveApplicationQueryDto,
    all = false,
    requestedEmployeeId?: string,
  ) {
    if (q.startDate && q.endDate && q.endDate < q.startDate)
      fail('INVALID_RANGE', 'End date precedes start date.', 400);
    if (
      requestedEmployeeId &&
      !(await this.reaches(actor, requestedEmployeeId, ['leave.view']))
    )
      throw new NotFoundException();
    const employeeId = requestedEmployeeId
      ? (
          await this.db.employee.findUnique({
            where: {
              companyId_id: {
                companyId: m.companyId,
                id: requestedEmployeeId,
              },
            },
            select: { id: true },
          })
        )?.id
      : all
        ? q.employeeId
        : (await selfEmployee(this.db, m)).id;
    if (requestedEmployeeId && !employeeId) throw new NotFoundException();
    const where: Prisma.LeaveRequestWhereInput = {
      companyId: m.companyId,
      ...(employeeId ? { employeeId } : {}),
      ...(all && !requestedEmployeeId
        ? {
            employee: {
              is: await this.access.employeeWhere(actor, 'leave.view'),
            },
          }
        : {}),
      ...(q.startDate ? { startDate: { gte: dateOnly(q.startDate) } } : {}),
      ...(q.endDate ? { endDate: { lte: dateOnly(q.endDate) } } : {}),
    };
    // Rows and total follow the statuses filter; the status counts below use
    // every other filter but not this one, so ALL and the tab badges stay put.
    const listed: Prisma.LeaveRequestWhereInput = {
      ...where,
      ...(q.statuses?.length ? { status: { in: q.statuses } } : {}),
    };
    const [data, total] = await this.db.$transaction([
      this.db.leaveRequest.findMany({
        where: listed,
        orderBy: { createdAt: 'desc' },
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
        include: {
          employee: {
            select: {
              id: true,
              employeeNo: true,
              name: true,
              department: { select: { id: true, name: true } },
            },
          },
          policy: true,
          files: {
            where: { archived: false },
            select: { originalName: true },
          },
        },
      }),
      this.db.leaveRequest.count({ where: listed }),
    ]);
    const statusCountValues = await Promise.all(
      LEAVE_STATUS_VALUES.map((status) =>
        this.db.leaveRequest.count({ where: { ...where, status } }),
      ),
    );
    return paginated(
      data.map((row) => this.serializeRequest(row)),
      total,
      q,
      {
        summary: {
          statusCounts: makeStatusCounts(
            LEAVE_STATUS_VALUES,
            statusCountValues,
          ),
        },
      },
    );
  }
  async available(
    tx: Prisma.TransactionClient,
    row: {
      companyId: string;
      employeeId: string;
      policyId: string;
      startDate: Date;
      id: string;
      days: Prisma.Decimal;
    },
  ) {
    const companyId = row.companyId;
    const [company, employee, policy] = await Promise.all([
      tx.company.findUniqueOrThrow({ where: { id: companyId } }),
      tx.employee.findUniqueOrThrow({
        where: { companyId_id: { companyId, id: row.employeeId } },
        select: balanceEmployeeFields,
      }),
      tx.leavePolicy.findUniqueOrThrow({
        where: { companyId_id: { companyId, id: row.policyId } },
      }),
    ]);
    const today = dateOnly(localDate(new Date(), company.timezone));
    const readBalance = await balanceReader(
      tx,
      companyId,
      [employee.id],
      [policy.id],
      row.startDate,
      today,
      company,
      row.id,
    );
    const funds = readBalance(employee, policy);
    if (
      new Prisma.Decimal(funds.balance).minus(funds.reserved).lessThan(row.days)
    )
      fail(
        'LEAVE_BALANCE_INSUFFICIENT',
        'Insufficient available leave balance.',
      );
  }
  async consume(
    tx: Prisma.TransactionClient,
    row: {
      id: string;
      companyId: string;
      employeeId: string;
      policyId: string;
      startDate: Date;
      days: Prisma.Decimal;
    },
    reverse = false,
  ) {
    await tx.leaveLedger.create({
      data: {
        companyId: row.companyId,
        employeeId: row.employeeId,
        policyId: row.policyId,
        requestId: row.id,
        year: row.startDate.getUTCFullYear(),
        days: reverse ? row.days : row.days.negated(),
        kind: reverse ? 'REVERSAL' : 'USAGE',
        reason: reverse ? 'Approved leave cancelled' : 'Leave approved',
        idempotencyKey: (reverse ? 'reverse:' : 'usage:') + row.id,
      },
    });
  }
  async submit(m: Membership, id: string) {
    const row = await this.db.leaveRequest.findUnique({
      where: { companyId_id: { companyId: m.companyId, id } },
    });
    if (!row) throw new NotFoundException();
    if (row.employeeId !== (await selfEmployee(this.db, m)).id)
      throw new ForbiddenException();
    if (!['PENDING', 'APPROVED'].includes(row.status))
      fail('INVALID_STATE', 'Only active leave can be returned.', 409);
    return { data: this.serializeRequest(row) };
  }
  /** Single step: anyone whose leave.approve reaches the employee decides; never their own leave. */
  async decide(m: Membership, actor: Actor, id: string, d: DecisionDto) {
    decisionComment(d);
    return this.db.$transaction(
      async (tx) => {
        const row = await tx.leaveRequest.findUnique({
          where: { companyId_id: { companyId: m.companyId, id } },
        });
        if (!row) throw new NotFoundException();
        if (actor.employeeId === row.employeeId)
          throw new ForbiddenException('You cannot approve your own request.');
        if (
          !(await this.access.canFor(
            actor,
            'leave.approve',
            row.employeeId,
            tx,
          ))
        ) {
          if (await this.reaches(actor, row.employeeId, ['leave.view'], tx))
            throw new ForbiddenException(
              'You cannot approve leave for this employee.',
            );
          throw new NotFoundException();
        }
        if (!pending.includes(row.status))
          fail('INVALID_STATE', 'Request is not awaiting a decision.', 409);
        await this.unlocked(tx, row);
        const status: RequestStatus =
          d.decision === 'REJECT' ? 'REJECTED' : 'APPROVED';
        if (status === 'APPROVED' && row.paid) {
          await this.available(tx, row);
          await this.consume(tx, row);
        }
        const data = await tx.leaveRequest.update({
          where: { companyId_id: { companyId: m.companyId, id } },
          data: {
            status,
            decisionComment: d.comment,
            decidedBy: m.userId,
            decidedAt: new Date(),
            approvalStage: null,
            pendingApproverMembershipId: null,
          },
        });
        await this.event(tx, m, id, 'LEAVE_' + d.decision, status, d.comment);
        return { data };
      },
      { isolationLevel: 'Serializable' },
    );
  }
  /** Your own leave, or leave of someone your leave.apply_on_behalf or leave.approve reaches. */
  async cancel(m: Membership, actor: Actor, id: string) {
    return this.db.$transaction(
      async (tx) => {
        const row = await tx.leaveRequest.findUnique({
          where: { companyId_id: { companyId: m.companyId, id } },
        });
        if (!row) throw new NotFoundException();
        if (
          !(await this.reaches(
            actor,
            row.employeeId,
            ['leave.apply_on_behalf', 'leave.approve'],
            tx,
          ))
        )
          throw new NotFoundException();
        if (['CANCELLED', 'REJECTED'].includes(row.status))
          fail('INVALID_STATE', 'Request cannot be cancelled.', 409);
        if (row.status !== 'PENDING') await this.unlocked(tx, row);
        const company = await tx.company.findUniqueOrThrow({
          where: { id: m.companyId },
        });
        if (row.startDate < dateOnly(localDate(new Date(), company.timezone)))
          fail(
            'LEAVE_ALREADY_STARTED',
            'Past leave requires an HR correction workflow.',
          );
        if (row.status === 'APPROVED' && row.paid)
          await this.consume(tx, row, true);
        const data = await tx.leaveRequest.update({
          where: { companyId_id: { companyId: m.companyId, id } },
          data: {
            status: 'CANCELLED',
            approvalStage: null,
            pendingApproverMembershipId: null,
          },
        });
        await this.event(tx, m, id, 'LEAVE_CANCELLED', 'CANCELLED');
        return { data };
      },
      { isolationLevel: 'Serializable' },
    );
  }
  /** Applications awaiting a decision that the caller's leave.approve reaches, never their own. */
  async pending(m: Membership, actor: Actor, q: LeaveApplicationQueryDto) {
    if (q.startDate && q.endDate && q.endDate < q.startDate)
      fail('INVALID_RANGE', 'End date precedes start date.', 400);
    const where: Prisma.LeaveRequestWhereInput = {
      companyId: m.companyId,
      ...(q.employeeId ? { employeeId: q.employeeId } : {}),
      ...(q.startDate ? { startDate: { gte: dateOnly(q.startDate) } } : {}),
      ...(q.endDate ? { endDate: { lte: dateOnly(q.endDate) } } : {}),
      status: {
        in: q.statuses?.length ? q.statuses : defaultPendingListStatuses,
      },
      employee: {
        is: await this.access.employeeWhere(actor, 'leave.approve'),
      },
      ...(actor.employeeId ? { NOT: { employeeId: actor.employeeId } } : {}),
    };
    const [data, total] = await this.db.$transaction([
      this.db.leaveRequest.findMany({
        where,
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
        orderBy: { createdAt: 'asc' },
        include: {
          employee: {
            select: {
              id: true,
              employeeNo: true,
              name: true,
              department: { select: { id: true, code: true, name: true } },
              position: {
                select: { id: true, code: true, title: true, jobLevel: true },
              },
            },
          },
          policy: true,
          files: {
            where: { archived: false },
            select: { originalName: true },
          },
        },
      }),
      this.db.leaveRequest.count({ where }),
    ]);
    const statusCountValues = await Promise.all(
      LEAVE_STATUS_VALUES.map((status) =>
        this.db.leaveRequest.count({ where: { ...where, status } }),
      ),
    );
    return paginated(
      data.map((row) => this.serializeRequest(row)),
      total,
      q,
      {
        summary: {
          statusCounts: makeStatusCounts(
            LEAVE_STATUS_VALUES,
            statusCountValues,
          ),
        },
      },
    );
  }
}
