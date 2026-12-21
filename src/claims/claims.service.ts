import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ClaimType, Membership, Prisma, RequestStatus } from '@prisma/client';
import { Database } from '../database.module';
import { Actor, CoveredEmployee } from '../auth/access';
import { AccessService } from '../auth/access.service';
import {
  notifyApproversInTransaction,
  notifyEmployeeInTransaction,
} from '../notifications/notifications.service';
import { PageDto, paginated } from '../common/page.dto';
import {
  ACTIVE_STATUS_VALUES,
  makeStatusCounts,
  REQUEST_STATUS_VALUES,
} from '../common/status-summary';
import {
  audit,
  dateOnly,
  dateString,
  DecisionDto,
  decisionComment,
  fail,
  selfEmployee,
} from '../common/domain';
import { receiptScanAccepted, validateClaimPolicy } from './claim-policy';
import {
  ClaimTypeDto,
  ClaimDto,
  PayClaimDto,
  ClaimQueryDto,
} from './claims.dto';

@Injectable()
export class ClaimsService {
  constructor(
    private db: Database,
    private access: AccessService,
  ) {}

  private serializeType(row: any) {
    return {
      ...row,
      maxAmount:
        row.maxAmount === null || row.maxAmount === undefined
          ? null
          : Number(row.maxAmount),
      effectiveFrom: row.effectiveFrom ? dateString(row.effectiveFrom) : null,
      effectiveTo: row.effectiveTo ? dateString(row.effectiveTo) : null,
    };
  }

  private serializeClaim(row: any) {
    return {
      ...row,
      date: row.date ? dateString(row.date) : row.date,
      amount:
        row.amount === null || row.amount === undefined
          ? 0
          : Number(row.amount),
      submittedAt: row.submittedAt?.toISOString() ?? null,
    };
  }

  async type(m: Membership, id: string) {
    const data = await this.db.claimType.findUnique({
      where: { companyId_id: { companyId: m.companyId, id } },
    });
    if (!data) throw new NotFoundException();
    return { data: this.serializeType(data) };
  }

  async types(m: Membership, q: PageDto) {
    const where: Prisma.ClaimTypeWhereInput = {
      companyId: m.companyId,
      ...(q.search
        ? {
            OR: [
              { code: { contains: q.search, mode: 'insensitive' } },
              { name: { contains: q.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };
    const [data, total] = await this.db.$transaction([
      this.db.claimType.findMany({
        where,
        orderBy: { code: 'asc' },
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
      this.db.claimType.count({ where }),
    ]);
    const statusCountValues = await Promise.all(
      ACTIVE_STATUS_VALUES.map((status) =>
        this.db.claimType.count({
          where: { ...where, active: status === 'ACTIVE' },
        }),
      ),
    );
    return paginated(
      data.map((row) => this.serializeType(row)),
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

  async createType(m: Membership, d: ClaimTypeDto) {
    const values = this.typeValues(d);
    return this.db.$transaction(async (tx) => {
      const data = await tx.claimType.create({
        data: { ...values, companyId: m.companyId },
      });
      await audit(tx, m, 'CLAIM_TYPE_CREATED', data.id);
      return { data };
    });
  }

  private typeValues(d: ClaimTypeDto) {
    if (!d.name.trim() || !d.code.trim())
      fail('INVALID_CLAIM_TYPE', 'Code and name cannot be blank.', 400);
    if (d.active === null || d.receiptRequired === null)
      fail('INVALID_CLAIM_TYPE', 'Boolean settings cannot be null.', 400);
    if (d.effectiveFrom && d.effectiveTo && d.effectiveTo < d.effectiveFrom)
      fail('INVALID_DATES', 'Type end date precedes start.', 400);
    if (d.maxAmount != null && new Prisma.Decimal(d.maxAmount).lte(0))
      fail('INVALID_AMOUNT', 'Maximum amount must be positive.', 400);
    return {
      ...d,
      active: d.active ?? true,
      receiptRequired: d.receiptRequired ?? false,
      description: d.description ?? null,
      maxAmount: d.maxAmount ?? null,
      effectiveFrom: d.effectiveFrom ? dateOnly(d.effectiveFrom) : null,
      effectiveTo: d.effectiveTo ? dateOnly(d.effectiveTo) : null,
    };
  }

  async updateType(m: Membership, id: string, d: ClaimTypeDto) {
    const values = this.typeValues(d);
    return this.db.$transaction(
      async (tx) => {
        const row = await tx.claimType.findUnique({
          where: { companyId_id: { companyId: m.companyId, id } },
        });
        if (!row) throw new NotFoundException();
        const data = await tx.claimType.update({
          where: { companyId_id: { companyId: m.companyId, id } },
          data: values,
        });
        await audit(tx, m, 'CLAIM_TYPE_UPDATED', id);
        return { data };
      },
      { isolationLevel: 'Serializable' },
    );
  }

  async deactivateType(m: Membership, id: string) {
    return this.db.$transaction(
      async (tx) => {
        const current = await tx.claimType.findUnique({
          where: { companyId_id: { companyId: m.companyId, id } },
        });
        if (!current) throw new NotFoundException();
        const active = !current.active;
        const data = await tx.claimType.update({
          where: { companyId_id: { companyId: m.companyId, id } },
          data: { active },
        });
        await audit(
          tx,
          m,
          active ? 'CLAIM_TYPE_ACTIVATED' : 'CLAIM_TYPE_DEACTIVATED',
          id,
        );
        return { data };
      },
      { isolationLevel: 'Serializable' },
    );
  }

  private async event(
    tx: Prisma.TransactionClient,
    m: Membership,
    id: string,
    action: string,
    status: RequestStatus,
    comment?: string,
  ) {
    await tx.claimEvent.create({
      data: {
        companyId: m.companyId,
        claimId: id,
        actorId: m.userId,
        action,
        status,
        comment,
      },
    });
    await audit(tx, m, action, id);
    if (action === 'CLAIM_APPROVE' || action === 'CLAIM_REJECT') {
      const claim = await tx.claim.findUnique({
        where: { companyId_id: { companyId: m.companyId, id } },
        select: { employeeId: true },
      });
      if (claim)
        await notifyEmployeeInTransaction(tx, {
          companyId: m.companyId,
          employeeId: claim.employeeId,
          kind: 'CLAIM_DECISION',
          title: status === 'REJECTED' ? 'Claim rejected' : 'Claim updated',
          message:
            status === 'REJECTED'
              ? 'Your claim was rejected.'
              : status === 'APPROVED'
                ? 'Your claim was approved.'
                : 'Your claim was updated.',
          dedupeKey: `CLAIM_DECISION:${id}:${status}`,
          sourceType: 'CLAIM',
          sourceId: id,
          settingKey: 'claims',
          payload: { claimId: id, status },
        });
    }
  }

  /**
   * Submits the claim. It is approved at once when the submitter holds
   * claim.skip_approval for this employee (and it is not their own); otherwise everyone
   * whose claim.approve reaches the employee is notified.
   */
  private async routeClaim(
    tx: Prisma.TransactionClient,
    m: Membership,
    actor: Actor,
    employee: CoveredEmployee,
    type: Pick<
      ClaimType,
      | 'id'
      | 'code'
      | 'name'
      | 'receiptRequired'
      | 'maxAmount'
      | 'effectiveFrom'
      | 'effectiveTo'
    >,
    claimId: string,
    receipts: { id: string }[],
  ) {
    const autoApprove =
      employee.id !== actor.employeeId &&
      (await this.access.canFor(actor, 'claim.skip_approval', employee.id, tx));
    const submittedAt = new Date();
    const data = await tx.claim.update({
      where: { companyId_id: { companyId: m.companyId, id: claimId } },
      data: {
        status: autoApprove ? 'APPROVED' : 'PENDING',
        approvalStage: null,
        pendingApproverMembershipId: null,
        managerId: employee.managerId,
        submittedAt,
        decisionComment: autoApprove
          ? 'Auto-approved: submitted by someone who may skip claim approval for this employee.'
          : null,
        decidedBy: autoApprove ? m.userId : null,
        policySnapshot: {
          typeId: type.id,
          code: type.code,
          name: type.name,
          receiptRequired: type.receiptRequired,
          maxAmount: type.maxAmount?.toFixed(2) ?? null,
          effectiveFrom: type.effectiveFrom?.toISOString().slice(0, 10) ?? null,
          effectiveTo: type.effectiveTo?.toISOString().slice(0, 10) ?? null,
          receiptIds: receipts.map((file) => file.id),
        },
      },
    });
    await this.event(
      tx,
      m,
      claimId,
      'CLAIM_SUBMITTED',
      autoApprove ? 'APPROVED' : 'PENDING',
    );
    if (!autoApprove) {
      const approvers = await this.access.holders(
        m.companyId,
        'claim.approve',
        employee,
        tx,
      );
      await notifyApproversInTransaction(tx, {
        companyId: m.companyId,
        userIds: approvers.map((approver) => approver.userId),
        kind: 'CLAIM_APPROVAL_REQUIRED',
        title: 'Claim approval required',
        message: 'An expense claim is waiting for your review.',
        dedupeKey: `CLAIM_APPROVAL_REQUIRED:${claimId}`,
        sourceType: 'CLAIM',
        sourceId: claimId,
        payload: { status: 'PENDING', claimId },
        settingKey: 'claims',
      });
    }
    return data;
  }

  /** Your own record needs claim.apply; anyone else's needs claim.apply_on_behalf over them. */
  private async resolveEmployee(
    tx: Prisma.TransactionClient,
    m: Membership,
    actor: Actor,
    employeeId?: string,
  ) {
    if (!employeeId || employeeId === m.employeeId) {
      const self = await selfEmployee(tx, m);
      if (!(await this.access.canFor(actor, 'claim.apply', self.id, tx)))
        fail('PERMISSION_DENIED', 'You cannot submit claims.', 403);
      return self;
    }
    if (
      !(await this.access.canFor(
        actor,
        'claim.apply_on_behalf',
        employeeId,
        tx,
      ))
    )
      throw new NotFoundException('Active employee not found.');
    const employee = await tx.employee.findFirst({
      where: { companyId: m.companyId, id: employeeId, active: true },
    });
    if (!employee) throw new NotFoundException('Active employee not found.');
    return employee;
  }

  async detail(m: Membership, actor: Actor, id: string) {
    const data = await this.db.claim.findUnique({
      where: { companyId_id: { companyId: m.companyId, id } },
      include: {
        employee: {
          select: {
            id: true,
            employeeNo: true,
            name: true,
            department: { select: { id: true, name: true } },
          },
        },
        type: { select: { id: true, code: true, name: true } },
        events: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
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
        },
      },
    });
    if (!data || !(await this.mayView(actor, data.employeeId)))
      throw new NotFoundException();
    return { data: this.serializeClaim(data) };
  }

  /** Own claims, or claims of employees that claim.view, claim.approve or claim.pay reaches. */
  private async mayView(actor: Actor, employeeId: string) {
    if (actor.employeeId === employeeId) return true;
    for (const permission of [
      'claim.view',
      'claim.approve',
      'claim.pay',
    ] as const)
      if (await this.access.canFor(actor, permission, employeeId)) return true;
    return false;
  }

  async edit(m: Membership, id: string, d: ClaimDto) {
    return this.db.$transaction(
      async (tx) => {
        const row = await tx.claim.findUnique({
          where: { companyId_id: { companyId: m.companyId, id } },
        });
        if (!row) throw new NotFoundException();
        const e = await selfEmployee(tx, m);
        if (row.employeeId !== e.id) throw new ForbiddenException();
        void d;
        void e;
        fail(
          'INVALID_STATE',
          'Claims are submitted when they are created and cannot be edited.',
          409,
        );
      },
      { isolationLevel: 'Serializable' },
    );
  }

  async create(m: Membership, actor: Actor, d: ClaimDto) {
    if (new Prisma.Decimal(d.amount).lte(0))
      fail('INVALID_AMOUNT', 'Claim amount must be greater than zero.');
    return this.db.$transaction(
      async (tx) => {
        const e = await this.resolveEmployee(tx, m, actor, d.employeeId);
        const type = await tx.claimType.findFirst({
          where: { id: d.typeId, companyId: m.companyId, active: true },
        });
        if (!type) throw new NotFoundException('Claim type not found.');
        validateClaimPolicy(
          type,
          dateOnly(d.date),
          new Prisma.Decimal(d.amount),
        );
        if (!d.description.trim())
          fail('DESCRIPTION_REQUIRED', 'Describe the expense.', 400);
        if (dateOnly(d.date) < e.joinedDate)
          fail('CLAIM_BEFORE_EMPLOYMENT', 'Claim date precedes employment.');
        const created = await tx.claim.create({
          data: {
            ...d,
            date: dateOnly(d.date),
            employeeId: e.id,
            managerId: e.managerId,
            companyId: m.companyId,
          },
        });
        const data = await this.routeClaim(
          tx,
          m,
          actor,
          e,
          type,
          created.id,
          [],
        );
        return { data };
      },
      { isolationLevel: 'Serializable' },
    );
  }

  /**
   * own: your claims. all: claims of employees claim.view reaches.
   * pending: claims awaiting a decision that you may approve (never your own).
   */
  async list(
    m: Membership,
    actor: Actor,
    q: ClaimQueryDto,
    mode: 'own' | 'all' | 'pending',
  ) {
    if (q.from && q.to && q.to < q.from)
      fail('INVALID_RANGE', 'End date precedes start date.', 400);
    let where: Prisma.ClaimWhereInput = { companyId: m.companyId };
    if (mode === 'own') where.employeeId = (await selfEmployee(this.db, m)).id;
    if (mode === 'all')
      where.employee = {
        is: await this.access.employeeWhere(actor, 'claim.view'),
      };
    if (mode === 'pending')
      where = {
        ...where,
        status: 'PENDING',
        employee: {
          is: await this.access.employeeWhere(actor, 'claim.approve'),
        },
        ...(actor.employeeId ? { NOT: { employeeId: actor.employeeId } } : {}),
      };
    const statusWhere = where;
    const filters = {
      typeId: q.typeId,
      employeeId: q.employeeId,
      ...(q.search
        ? { description: { contains: q.search, mode: 'insensitive' as const } }
        : {}),
      ...(q.from || q.to
        ? {
            date: {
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
    const [data, total] = await this.db.$transaction([
      this.db.claim.findMany({
        where,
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
          type: { select: { id: true, code: true, name: true } },
          files: {
            where: { archived: false },
            select: { originalName: true },
          },
        },
      }),
      this.db.claim.count({ where }),
    ]);
    const statusCountValues = await Promise.all(
      REQUEST_STATUS_VALUES.map((status) =>
        this.db.claim.count({
          where: { AND: [statusWhere, { ...filters, status }] },
        }),
      ),
    );
    return paginated(
      data.map((row) => this.serializeClaim(row)),
      total,
      q,
      {
        summary: {
          statusCounts: makeStatusCounts(
            REQUEST_STATUS_VALUES,
            statusCountValues,
          ),
        },
      },
    );
  }

  async submit(m: Membership, actor: Actor, id: string) {
    return this.db.$transaction(
      async (tx) => {
        const row = await tx.claim.findUnique({
          where: { companyId_id: { companyId: m.companyId, id } },
        });
        if (!row) throw new NotFoundException();
        const employee = await selfEmployee(tx, m);
        if (row.employeeId !== employee.id) throw new ForbiddenException();
        if (row.status === 'PENDING' && row.submittedAt) return { data: row };
        if (row.status !== 'PENDING')
          fail('INVALID_STATE', 'Only pending claims can be submitted.', 409);
        const type = await tx.claimType.findUnique({
          where: { companyId_id: { companyId: m.companyId, id: row.typeId } },
        });
        if (!type) throw new NotFoundException('Claim type not found.');
        validateClaimPolicy(type, row.date, row.amount);
        if (row.date < employee.joinedDate)
          fail('CLAIM_BEFORE_EMPLOYMENT', 'Claim date precedes employment.');
        const receipts = await tx.storedFile.findMany({
          where: {
            companyId: m.companyId,
            employeeId: row.employeeId,
            claimId: id,
            category: 'CLAIM_RECEIPT',
            archived: false,
          },
        });
        if (type.receiptRequired && !receipts.length)
          fail('CLAIM_RECEIPT_REQUIRED', 'Attach a receipt before submission.');
        if (receipts.some((file) => !receiptScanAccepted(file.scanStatus)))
          fail(
            'FILE_QUARANTINED',
            'All attached receipts must pass scanning before submission.',
            409,
          );
        const data = await this.routeClaim(
          tx,
          m,
          actor,
          employee,
          type,
          id,
          receipts,
        );
        return { data };
      },
      { isolationLevel: 'Serializable' },
    );
  }

  /** Single step: anyone whose claim.approve reaches the employee decides; never your own claim. */
  async decide(m: Membership, actor: Actor, id: string, d: DecisionDto) {
    decisionComment(d);
    return this.db.$transaction(
      async (tx) => {
        const row = await tx.claim.findUnique({
          where: { companyId_id: { companyId: m.companyId, id } },
        });
        if (!row) throw new NotFoundException();
        if (row.employeeId === actor.employeeId)
          throw new ForbiddenException('You cannot approve your own claim.');
        if (
          !(await this.access.canFor(
            actor,
            'claim.approve',
            row.employeeId,
            tx,
          ))
        ) {
          if (await this.mayView(actor, row.employeeId))
            throw new ForbiddenException(
              'You cannot approve claims for this employee.',
            );
          throw new NotFoundException();
        }
        if (row.status !== 'PENDING')
          fail('INVALID_STATE', 'Claim is not awaiting a decision.', 409);
        const status: RequestStatus =
          d.decision === 'REJECT' ? 'REJECTED' : 'APPROVED';
        const data = await tx.claim.update({
          where: { companyId_id: { companyId: m.companyId, id } },
          data: {
            status,
            approvalStage: null,
            pendingApproverMembershipId: null,
            decisionComment: d.comment,
            decidedBy: m.userId,
          },
        });
        await this.event(tx, m, id, 'CLAIM_' + d.decision, status, d.comment);
        return { data };
      },
      { isolationLevel: 'Serializable' },
    );
  }

  async cancel(m: Membership, id: string) {
    return this.db.$transaction(
      async (tx) => {
        const row = await tx.claim.findUnique({
          where: { companyId_id: { companyId: m.companyId, id } },
        });
        if (!row) throw new NotFoundException();
        if (row.employeeId !== (await selfEmployee(tx, m)).id)
          throw new ForbiddenException();
        if (row.status !== 'PENDING')
          fail(
            'INVALID_STATE',
            'Only unapproved claims may be cancelled.',
            409,
          );
        const data = await tx.claim.update({
          where: { companyId_id: { companyId: m.companyId, id } },
          data: {
            status: 'CANCELLED',
            approvalStage: null,
            pendingApproverMembershipId: null,
          },
        });
        await this.event(tx, m, id, 'CLAIM_CANCELLED', 'CANCELLED');
        return { data };
      },
      { isolationLevel: 'Serializable' },
    );
  }

  async pay(m: Membership, actor: Actor, id: string, d: PayClaimDto) {
    if (!d.paymentReference.trim())
      fail('PAYMENT_REFERENCE_REQUIRED', 'Provide a payment reference.', 400);
    return this.db.$transaction(
      async (tx) => {
        const row = await tx.claim.findUnique({
          where: { companyId_id: { companyId: m.companyId, id } },
        });
        if (
          !row ||
          !(await this.access.canFor(actor, 'claim.pay', row.employeeId, tx))
        )
          throw new NotFoundException();
        // PAYROLL claims are settled by paying their payroll run.
        if (
          row.status !== 'APPROVED' ||
          !['BANK_TRANSFER', 'CASH'].includes(row.paymentMethod)
        )
          fail(
            'INVALID_STATE',
            'Only approved bank-transfer or cash claims can be marked paid.',
            409,
          );
        if (dateOnly(d.paymentDate) < row.date)
          fail('INVALID_PAYMENT_DATE', 'Payment cannot precede claim date.');
        const data = await tx.claim.update({
          where: { companyId_id: { companyId: m.companyId, id } },
          data: {
            status: 'PAID',
            paymentDate: dateOnly(d.paymentDate),
            paymentReference: d.paymentReference,
          },
        });
        await this.event(tx, m, id, 'CLAIM_PAID', 'PAID');
        return { data };
      },
      { isolationLevel: 'Serializable' },
    );
  }
}
