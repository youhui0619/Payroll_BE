import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ClaimType, Membership, Prisma, RequestStatus } from '@prisma/client';
import { Database } from '../database.module';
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
  privileged,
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
  constructor(private db: Database) {}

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
                : 'Your claim moved to the next approval stage.',
          dedupeKey: `CLAIM_DECISION:${id}:${status}`,
          sourceType: 'CLAIM',
          sourceId: id,
          settingKey: 'claims',
          payload: { claimId: id, status },
        });
    }
  }

  private async routeClaim(
    tx: Prisma.TransactionClient,
    m: Membership,
    employee: { id: string; managerId: string | null },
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
    const manager = employee.managerId
      ? await tx.employee.findFirst({
          where: {
            companyId: m.companyId,
            id: employee.managerId,
            active: true,
          },
        })
      : null;
    const creatingForAnotherEmployee =
      employee.id !== m.employeeId && privileged(m, ['OWNER', 'HR', 'FINANCE']);
    const autoApprove = !manager && creatingForAnotherEmployee;
    const approvalStage = autoApprove
      ? null
      : manager
        ? ('MANAGER' as const)
        : ('HR' as const);
    const managerMembership = manager
      ? await tx.membership.findFirst({
          where: {
            companyId: m.companyId,
            employeeId: manager.id,
            active: true,
          },
          select: { id: true },
        })
      : null;
    const submittedAt = new Date();
    const data = await tx.claim.update({
      where: { companyId_id: { companyId: m.companyId, id: claimId } },
      data: {
        status: autoApprove ? 'APPROVED' : 'PENDING',
        approvalStage,
        pendingApproverMembershipId: managerMembership?.id ?? null,
        managerId: manager?.id ?? null,
        submittedAt,
        decisionComment: autoApprove
          ? 'Auto-approved: created by HR, Finance or owner for an employee without an active reporting manager.'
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
    if (!autoApprove)
      await notifyApproversInTransaction(tx, {
        companyId: m.companyId,
        ...(data.managerId
          ? { employeeId: data.managerId }
          : { roles: ['OWNER', 'HR', 'FINANCE'] }),
        kind: 'CLAIM_APPROVAL_REQUIRED',
        title: 'Claim approval required',
        message: 'An expense claim is waiting for your review.',
        dedupeKey: `CLAIM_APPROVAL_REQUIRED:${claimId}:${approvalStage}`,
        sourceType: 'CLAIM',
        sourceId: claimId,
        payload: {
          status: 'PENDING',
          approvalStage,
          claimId,
        },
        settingKey: 'claims',
      });
    return data;
  }

  private async resolveEmployee(
    tx: Prisma.TransactionClient,
    m: Membership,
    employeeId?: string,
  ) {
    if (!employeeId || employeeId === m.employeeId) return selfEmployee(tx, m);
    if (!privileged(m, ['OWNER', 'HR', 'FINANCE']))
      throw new ForbiddenException();
    const employee = await tx.employee.findFirst({
      where: { companyId: m.companyId, id: employeeId, active: true },
    });
    if (!employee) throw new NotFoundException('Active employee not found.');
    return employee;
  }

  async detail(m: Membership, id: string) {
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
    if (
      !data ||
      !(
        m.employeeId === data.employeeId ||
        privileged(m, ['OWNER', 'HR', 'FINANCE']) ||
        (!!m.employeeId && m.employeeId === data.managerId)
      )
    )
      throw new NotFoundException();
    return { data: this.serializeClaim(data) };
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

  async create(m: Membership, d: ClaimDto) {
    if (new Prisma.Decimal(d.amount).lte(0))
      fail('INVALID_AMOUNT', 'Claim amount must be greater than zero.');
    return this.db.$transaction(
      async (tx) => {
        const e = await this.resolveEmployee(tx, m, d.employeeId);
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
        const data = await this.routeClaim(tx, m, e, type, created.id, []);
        return { data };
      },
      { isolationLevel: 'Serializable' },
    );
  }

  async list(m: Membership, q: ClaimQueryDto, mode: 'own' | 'all' | 'pending') {
    if (
      mode === 'pending' &&
      !m.employeeId &&
      !privileged(m, ['OWNER', 'HR', 'FINANCE'])
    )
      return paginated([], 0, q, {
        summary: { statusCounts: makeStatusCounts(REQUEST_STATUS_VALUES) },
      });
    if (q.from && q.to && q.to < q.from)
      fail('INVALID_RANGE', 'End date precedes start date.', 400);
    let where: Prisma.ClaimWhereInput = { companyId: m.companyId };
    if (mode === 'own') where.employeeId = (await selfEmployee(this.db, m)).id;
    if (mode === 'pending')
      where = {
        ...where,
        status: 'PENDING',
        ...(privileged(m, ['OWNER'])
          ? {}
          : {
              OR: [
                ...(privileged(m, ['HR', 'FINANCE'])
                  ? [
                      { approvalStage: 'HR' as const },
                      { approvalStage: 'FINANCE' as const },
                    ]
                  : []),
                ...(!privileged(m, ['HR', 'FINANCE']) && m.employeeId
                  ? [
                      {
                        approvalStage: 'MANAGER' as const,
                        managerId: m.employeeId,
                      },
                    ]
                  : []),
                { pendingApproverMembershipId: m.id },
              ],
            }),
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

  async submit(m: Membership, id: string) {
    return this.db.$transaction(
      async (tx) => {
        const row = await tx.claim.findUnique({
          where: { companyId_id: { companyId: m.companyId, id } },
        });
        if (!row) throw new NotFoundException();
        const employee = await selfEmployee(tx, m);
        if (row.employeeId !== employee.id) throw new ForbiddenException();
        if (row.status === 'PENDING' && row.approvalStage)
          return { data: row };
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
        const data = await this.routeClaim(tx, m, employee, type, id, receipts);
        return { data };
      },
      { isolationLevel: 'Serializable' },
    );
  }

  async decide(m: Membership, id: string, d: DecisionDto) {
    decisionComment(d);
    return this.db.$transaction(
      async (tx) => {
        const row = await tx.claim.findUnique({
          where: { companyId_id: { companyId: m.companyId, id } },
        });
        if (!row) throw new NotFoundException();
        if (row.status !== 'PENDING')
          fail('INVALID_STATE', 'Claim is not awaiting a decision.', 409);
        if (row.employeeId === m.employeeId)
          throw new ForbiddenException('You cannot approve your own claim.');
        const allowed =
          row.approvalStage === 'MANAGER'
            ? m.employeeId === row.managerId ||
              m.id === row.pendingApproverMembershipId ||
              privileged(m, ['OWNER'])
            : row.approvalStage === 'FINANCE'
              ? privileged(m, ['OWNER', 'HR', 'FINANCE'])
              : row.approvalStage === 'HR'
                ? privileged(m, ['OWNER', 'HR', 'FINANCE'])
                : false;
        if (!allowed) throw new ForbiddenException();
        const status: RequestStatus =
          d.decision === 'REJECT'
            ? 'REJECTED'
            : row.approvalStage === 'MANAGER'
              ? 'PENDING'
              : 'APPROVED';
        const approvalStage =
          status === 'PENDING' && row.approvalStage === 'MANAGER'
            ? ('FINANCE' as const)
            : null;
        const data = await tx.claim.update({
          where: { companyId_id: { companyId: m.companyId, id } },
          data: {
            status,
            approvalStage,
            pendingApproverMembershipId: null,
            decisionComment: d.comment,
            decidedBy: m.userId,
          },
        });
        await this.event(tx, m, id, 'CLAIM_' + d.decision, status, d.comment);
        if (status === 'PENDING' && approvalStage === 'FINANCE')
          await notifyApproversInTransaction(tx, {
            companyId: m.companyId,
            roles: ['OWNER', 'HR', 'FINANCE'],
            kind: 'CLAIM_APPROVAL_REQUIRED',
            title: 'Claim approval required',
            message: 'An expense claim is waiting for Finance review.',
            dedupeKey: `CLAIM_APPROVAL_REQUIRED:${id}:FINANCE`,
            sourceType: 'CLAIM',
            sourceId: id,
            payload: { status, approvalStage, claimId: id },
            settingKey: 'claims',
          });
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

  async pay(m: Membership, id: string, d: PayClaimDto) {
    if (!d.paymentReference.trim())
      fail('PAYMENT_REFERENCE_REQUIRED', 'Provide a payment reference.', 400);
    return this.db.$transaction(
      async (tx) => {
        const row = await tx.claim.findUnique({
          where: { companyId_id: { companyId: m.companyId, id } },
        });
        if (!row) throw new NotFoundException();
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
