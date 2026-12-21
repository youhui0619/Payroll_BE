import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Membership, Prisma } from '@prisma/client';
import { Database } from '../database.module';
import { Actor } from '../auth/access';
import { AccessService } from '../auth/access.service';
import { PermissionKey } from '../auth/permissions';
import { notifyApproversInTransaction } from '../notifications/notifications.service';
import {
  audit,
  dateOnly,
  dateString,
  DecisionDto,
  decisionComment,
  fail,
  forbidSelfPayChange,
} from '../common/domain';
import { paginated } from '../common/page.dto';
import { NumberingService } from '../numbering/numbering.service';
import {
  CommissionRecordDto,
  CommissionRecordQueryDto,
  PAYMENT_MODES,
  RECORD_STATUSES,
  UpdateCommissionRecordDto,
} from './commission.dto';

export const DEFAULT_COMMISSION_NUMBER_FORMAT =
  'COM-{YYYY}-{MM}-{EMPLOYEE_ID}-{NUMBERING}';

type UserSummary = { id: string; name: string | null; email: string };

const decimalNumber = (value: Prisma.Decimal | null | undefined) =>
  value === null || value === undefined ? null : value.toNumber();

@Injectable()
export class CommissionService {
  constructor(
    private db: Database,
    private numbering: NumberingService,
    private access: AccessService = new AccessService(db),
  ) {}

  /** 404 unless one of the permissions reaches the employee. */
  private async reach(
    actor: Actor,
    employeeId: string,
    permissions: readonly PermissionKey[],
    client: Prisma.TransactionClient | Database = this.db,
  ) {
    for (const permission of permissions)
      if (await this.access.canFor(actor, permission, employeeId, client))
        return;
    throw new NotFoundException();
  }

  private recordInclude = {
    employee: {
      select: {
        id: true,
        employeeNo: true,
        name: true,
        department: { select: { id: true, code: true, name: true } },
        position: { select: { id: true, code: true, title: true } },
      },
    },
  };

  /** Loads the users referenced by approvedBy / createdBy in one query. */
  private async userMap(
    db: Prisma.TransactionClient | Database,
    rows: { approvedBy?: string | null; createdBy?: string | null }[],
  ) {
    const ids = [
      ...new Set(
        rows
          .flatMap((row) => [row.approvedBy, row.createdBy])
          .filter((id): id is string => !!id),
      ),
    ];
    if (!ids.length) return new Map<string, UserSummary>();
    const users = await db.user.findMany({
      where: { id: { in: ids } },
      select: { id: true, fullName: true, email: true },
    });
    return new Map<string, UserSummary>(
      users.map((user) => [
        user.id,
        { id: user.id, name: user.fullName, email: user.email },
      ]),
    );
  }

  private async serializeRecords(
    db: Prisma.TransactionClient | Database,
    rows: any[],
  ) {
    const users = await this.userMap(db, rows);
    return rows.map((row) => this.serializeRecord(row, users));
  }

  private async serializeOne(
    db: Prisma.TransactionClient | Database,
    row: any,
  ) {
    return (await this.serializeRecords(db, [row]))[0];
  }

  private serializeRecord(row: any, users = new Map<string, UserSummary>()) {
    const approver = row.approvedBy
      ? (users.get(row.approvedBy) ?? null)
      : null;
    const creator = row.createdBy ? (users.get(row.createdBy) ?? null) : null;
    return {
      ...row,
      approver,
      creator,
      employeeName: row.employee?.name ?? null,
      employeeNo: row.employee?.employeeNo ?? null,
      amount: decimalNumber(row.amount),
      effectiveFrom: row.effectiveFrom ? dateString(row.effectiveFrom) : null,
      effectiveTo: row.effectiveTo ? dateString(row.effectiveTo) : null,
      createdAt: row.createdAt?.toISOString?.() ?? row.createdAt,
      updatedAt: row.updatedAt?.toISOString?.() ?? row.updatedAt,
      approvedAt: row.approvedAt?.toISOString?.() ?? row.approvedAt,
      paidAt: row.paidAt?.toISOString?.() ?? row.paidAt,
    };
  }

  private validateDates(
    paymentMode: (typeof PAYMENT_MODES)[number],
    effectiveFrom: Date,
    effectiveTo: Date | null,
  ) {
    if (paymentMode === 'ONE_TIME' && effectiveTo)
      fail(
        'INVALID_COMMISSION_PERIOD',
        'One-time commissions must not have an effective end date.',
        400,
      );
    if (effectiveTo && effectiveTo < effectiveFrom)
      fail(
        'INVALID_COMMISSION_PERIOD',
        'Effective end date cannot precede the effective start date.',
        400,
      );
  }

  /** Active employee that the caller's commission.manage reaches. */
  private async resolveEmployee(
    tx: Prisma.TransactionClient,
    m: Membership,
    actor: Actor,
    employeeId: string,
  ) {
    const employee = await tx.employee.findFirst({
      where: { companyId: m.companyId, id: employeeId, active: true },
      select: {
        id: true,
        employeeNo: true,
        name: true,
        managerId: true,
        departmentId: true,
        locationId: true,
      },
    });
    if (
      !employee ||
      !(await this.access.canFor(actor, 'commission.manage', employee.id, tx))
    )
      throw new NotFoundException('Active employee not found.');
    return employee;
  }

  private async generateCode(
    tx: Prisma.TransactionClient,
    m: Membership,
    employeeNo: string,
    effectiveFrom: Date,
  ) {
    const setting = await tx.payrollSettings.findUnique({
      where: { companyId: m.companyId },
      select: { commissionAndIncentivesNumberFormat: true },
    });
    // No settings row yet: use the default format. A saved row with a null
    // format means numbering was switched off for commissions.
    const format = setting
      ? setting.commissionAndIncentivesNumberFormat
      : DEFAULT_COMMISSION_NUMBER_FORMAT;
    if (!format) return null;
    return this.numbering.generate({
      tx,
      companyId: m.companyId,
      counterType: 'COMMISSION_INCENTIVES',
      format,
      tokens: {
        YYYY: effectiveFrom.getUTCFullYear(),
        MM: String(effectiveFrom.getUTCMonth() + 1).padStart(2, '0'),
        EMPLOYEE_ID: employeeNo,
        EMPLOYEE_NO: employeeNo,
      },
    });
  }

  private normalize(d: Partial<CommissionRecordDto>, current?: any) {
    const paymentMode = d.paymentMode ?? current?.paymentMode ?? 'ONE_TIME';
    if (!(PAYMENT_MODES as readonly string[]).includes(paymentMode))
      fail('INVALID_PAYMENT_MODE', 'Choose ONE_TIME or RECURRING.', 400);

    const amount =
      d.amount === undefined
        ? new Prisma.Decimal(current?.amount ?? 0)
        : new Prisma.Decimal(String(d.amount));
    if (!amount.isFinite() || amount.lte(0) || amount.gte('1000000000000'))
      fail(
        'INVALID_COMMISSION_AMOUNT',
        'Commission amount must be positive.',
        400,
      );

    const effectiveFrom = d.effectiveFrom
      ? dateOnly(d.effectiveFrom)
      : current?.effectiveFrom;
    if (!effectiveFrom)
      fail('EFFECTIVE_FROM_REQUIRED', 'Effective start date is required.', 400);

    let effectiveTo: Date | null =
      d.effectiveTo === undefined
        ? (current?.effectiveTo ?? null)
        : d.effectiveTo
          ? dateOnly(d.effectiveTo)
          : null;
    if (paymentMode === 'ONE_TIME') effectiveTo = null;
    this.validateDates(paymentMode, effectiveFrom, effectiveTo);

    return {
      paymentMode,
      amount,
      effectiveFrom,
      effectiveTo,
      referenceId:
        d.referenceId === undefined
          ? (current?.referenceId ?? null)
          : d.referenceId?.trim() || null,
      description:
        d.description === undefined
          ? (current?.description ?? null)
          : d.description?.trim() || null,
      notes:
        d.notes === undefined
          ? (current?.notes ?? null)
          : d.notes?.trim() || null,
    };
  }

  /**
   * Approved at once when the creator holds commission.skip_approval for this
   * employee (and it is not their own); otherwise everyone whose
   * commission.approve reaches the employee is notified.
   */
  async createRecord(m: Membership, actor: Actor, d: CommissionRecordDto) {
    return this.db.$transaction(
      async (tx) => {
        const employee = await this.resolveEmployee(tx, m, actor, d.employeeId);
        forbidSelfPayChange(m, employee.id, actor);
        const autoApprove =
          employee.id !== actor.employeeId &&
          (await this.access.canFor(
            actor,
            'commission.skip_approval',
            employee.id,
            tx,
          ));
        const values = this.normalize(d);
        const code = await this.generateCode(
          tx,
          m,
          employee.employeeNo,
          values.effectiveFrom,
        );
        const data = await tx.employeeCommission.create({
          data: {
            companyId: m.companyId,
            employeeId: employee.id,
            code,
            ...values,
            status: autoApprove ? 'APPROVED' : 'PENDING',
            createdBy: m.userId,
            ...(autoApprove
              ? {
                  approvedBy: m.userId,
                  approvedAt: new Date(),
                  approvalComment:
                    'Auto-approved: created by someone who may skip commission approval for this employee.',
                }
              : {}),
          },
          include: this.recordInclude,
        });
        await audit(
          tx,
          m,
          autoApprove ? 'COMMISSION_AUTO_APPROVED' : 'COMMISSION_CREATED',
          data.id,
        );
        if (!autoApprove) {
          const approvers = await this.access.holders(
            m.companyId,
            'commission.approve',
            employee,
            tx,
          );
          await notifyApproversInTransaction(tx, {
            companyId: m.companyId,
            userIds: approvers
              .filter((approver) => approver.userId !== m.userId)
              .map((approver) => approver.userId),
            kind: 'COMMISSION_APPROVAL_REQUIRED',
            title: 'Commission approval required',
            message: 'A commission record is waiting for your review.',
            dedupeKey: `COMMISSION_APPROVAL_REQUIRED:${data.id}`,
            sourceType: 'COMMISSION',
            sourceId: data.id,
            payload: { status: 'PENDING', commissionId: data.id },
          });
        }
        return { data: await this.serializeOne(tx, data) };
      },
      { isolationLevel: 'Serializable' },
    );
  }

  async updateRecord(
    m: Membership,
    actor: Actor,
    id: string,
    d: UpdateCommissionRecordDto,
  ) {
    return this.db.$transaction(
      async (tx) => {
        const current = await tx.employeeCommission.findUnique({
          where: { companyId_id: { companyId: m.companyId, id } },
        });
        if (!current) throw new NotFoundException();
        await this.reach(actor, current.employeeId, ['commission.manage'], tx);
        if (current.status !== 'PENDING')
          fail('INVALID_STATE', 'Only pending commissions can be edited.', 409);
        forbidSelfPayChange(m, current.employeeId, actor);

        const employee = await this.resolveEmployee(
          tx,
          m,
          actor,
          d.employeeId ?? current.employeeId,
        );
        forbidSelfPayChange(m, employee.id, actor);
        const values = this.normalize(d, current);
        const employeeChanged = employee.id !== current.employeeId;
        const dateChanged =
          values.effectiveFrom.getTime() !== current.effectiveFrom.getTime();
        const code =
          employeeChanged || dateChanged
            ? await this.generateCode(
                tx,
                m,
                employee.employeeNo,
                values.effectiveFrom,
              )
            : current.code;
        const data = await tx.employeeCommission.update({
          where: { companyId_id: { companyId: m.companyId, id } },
          data: {
            employeeId: employee.id,
            code,
            ...values,
          },
          include: this.recordInclude,
        });
        await audit(tx, m, 'COMMISSION_UPDATED', id);
        return { data: await this.serializeOne(tx, data) };
      },
      { isolationLevel: 'Serializable' },
    );
  }

  async deleteRecord(m: Membership, actor: Actor, id: string) {
    return this.db.$transaction(
      async (tx) => {
        const current = await tx.employeeCommission.findUnique({
          where: { companyId_id: { companyId: m.companyId, id } },
        });
        if (!current) throw new NotFoundException();
        await this.reach(actor, current.employeeId, ['commission.manage'], tx);
        if (current.status !== 'PENDING')
          fail(
            'INVALID_STATE',
            'Only pending commissions can be deleted.',
            409,
          );
        await tx.employeeCommission.delete({
          where: { companyId_id: { companyId: m.companyId, id } },
        });
        await audit(tx, m, 'COMMISSION_DELETED', id);
        return { data: { id } };
      },
      { isolationLevel: 'Serializable' },
    );
  }

  async record(m: Membership, actor: Actor, id: string) {
    const row = await this.db.employeeCommission.findUnique({
      where: { companyId_id: { companyId: m.companyId, id } },
      include: this.recordInclude,
    });
    if (!row) throw new NotFoundException();
    await this.reach(actor, row.employeeId, [
      'commission.view',
      'commission.approve',
      'commission.manage',
    ]);
    return { data: await this.serializeOne(this.db, row) };
  }

  /**
   * All records of employees commission.view reaches, or with `pending`, the
   * pending records the caller's commission.approve reaches (never their own).
   */
  async listRecords(
    m: Membership,
    actor: Actor,
    q: CommissionRecordQueryDto,
    pending = false,
  ) {
    if (q.from && q.to && q.to < q.from)
      fail('INVALID_RANGE', 'End date precedes start date.', 400);
    const scope: Prisma.EmployeeCommissionWhereInput = pending
      ? {
          employee: {
            is: await this.access.employeeWhere(actor, 'commission.approve'),
          },
          ...(actor.employeeId
            ? { NOT: { employeeId: actor.employeeId } }
            : {}),
        }
      : {
          employee: {
            is: await this.access.employeeWhere(actor, 'commission.view'),
          },
        };

    const baseWhere: Prisma.EmployeeCommissionWhereInput = {
      AND: [scope],
      companyId: m.companyId,
      employeeId: q.employeeId,
      paymentMode: q.paymentMode,
      ...(q.status ? { status: q.status } : {}),
      ...(q.from || q.to
        ? {
            effectiveFrom: {
              ...(q.from ? { gte: dateOnly(q.from) } : {}),
              ...(q.to ? { lte: dateOnly(q.to) } : {}),
            },
          }
        : {}),
      ...(q.search
        ? {
            OR: [
              { code: { contains: q.search, mode: 'insensitive' } },
              { referenceId: { contains: q.search, mode: 'insensitive' } },
              { description: { contains: q.search, mode: 'insensitive' } },
              {
                employee: { name: { contains: q.search, mode: 'insensitive' } },
              },
              {
                employee: {
                  employeeNo: { contains: q.search, mode: 'insensitive' },
                },
              },
            ],
          }
        : {}),
    };
    const where: Prisma.EmployeeCommissionWhereInput = pending
      ? { ...baseWhere, status: 'PENDING' }
      : baseWhere;
    const [rows, total] = await this.db.$transaction([
      this.db.employeeCommission.findMany({
        where,
        include: this.recordInclude,
        orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }],
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
      this.db.employeeCommission.count({ where }),
    ]);
    const statusCountValues = await Promise.all(
      RECORD_STATUSES.map((status) =>
        this.db.employeeCommission.count({
          where: { ...baseWhere, status },
        }),
      ),
    );
    return paginated(await this.serializeRecords(this.db, rows), total, q, {
      summary: {
        statusCounts: Object.fromEntries(
          RECORD_STATUSES.map((status, index) => [
            status,
            statusCountValues[index],
          ]),
        ),
      },
    });
  }

  /** Anyone whose commission.approve reaches the employee decides; never their own. */
  async decideRecord(m: Membership, actor: Actor, id: string, d: DecisionDto) {
    decisionComment(d);
    return this.db.$transaction(
      async (tx) => {
        const row = await tx.employeeCommission.findUnique({
          where: { companyId_id: { companyId: m.companyId, id } },
        });
        if (!row) throw new NotFoundException();
        if (row.employeeId === actor.employeeId)
          throw new ForbiddenException(
            'You cannot approve your own commission.',
          );
        if (
          !(await this.access.canFor(
            actor,
            'commission.approve',
            row.employeeId,
            tx,
          ))
        ) {
          await this.reach(
            actor,
            row.employeeId,
            ['commission.view', 'commission.manage'],
            tx,
          );
          throw new ForbiddenException(
            'You cannot approve commissions for this employee.',
          );
        }
        if (row.status !== 'PENDING')
          fail(
            'INVALID_STATE',
            'Commission record is not awaiting approval.',
            409,
          );
        const status = d.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';
        const data = await tx.employeeCommission.update({
          where: { companyId_id: { companyId: m.companyId, id } },
          data: {
            status,
            approvedBy: d.decision === 'APPROVE' ? m.userId : null,
            approvedAt: d.decision === 'APPROVE' ? new Date() : null,
            approvalComment: d.comment?.trim() || null,
          },
          include: this.recordInclude,
        });
        await audit(tx, m, `COMMISSION_${d.decision}`, id);
        return { data: await this.serializeOne(tx, data) };
      },
      { isolationLevel: 'Serializable' },
    );
  }

  async cancelRecord(m: Membership, actor: Actor, id: string) {
    return this.db.$transaction(
      async (tx) => {
        const row = await tx.employeeCommission.findUnique({
          where: { companyId_id: { companyId: m.companyId, id } },
        });
        if (!row) throw new NotFoundException();
        await this.reach(actor, row.employeeId, ['commission.manage'], tx);
        if (!['PENDING', 'APPROVED'].includes(row.status))
          fail(
            'INVALID_STATE',
            'Only pending or approved commissions can be cancelled.',
            409,
          );
        if (row.payrollRunId)
          fail(
            'COMMISSION_IN_PAYROLL',
            'This commission is in a calculated payroll run. Reopen that run before cancelling it.',
            409,
          );
        const data = await tx.employeeCommission.update({
          where: { companyId_id: { companyId: m.companyId, id } },
          data: { status: 'CANCELLED' },
          include: this.recordInclude,
        });
        await audit(tx, m, 'COMMISSION_CANCELLED', id);
        return { data: await this.serializeOne(tx, data) };
      },
      { isolationLevel: 'Serializable' },
    );
  }
}
