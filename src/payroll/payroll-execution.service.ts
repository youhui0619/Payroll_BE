import { Injectable, NotFoundException } from '@nestjs/common';
import { Membership, Prisma } from '@prisma/client';
import { Database } from '../database.module';
import { payrollEmployeeWhere } from './payroll-eligibility';
import { audit, dateOnly, fail } from '../common/domain';
import { Actor, covers, hasPermission } from '../auth/access';
import { AccessService } from '../auth/access.service';
import { PageDto, paginated } from '../common/page.dto';
import { CalculationPreviewDto } from './calculation-preview.dto';
import { CalculationPreviewService } from './calculation-preview.service';
import {
  CalculatePayrollDto,
  PayrollPaymentDto,
} from './payroll-execution.dto';
import { PayrollReopenDto } from './payroll-reopen.dto';
import { PayrollRegisterQueryDto } from './payroll-register.dto';
import { createNotificationInTransaction } from '../notifications/notifications.service';
import { renderPayslipPdf } from './payslip-pdf';
import { csv } from '../reports/reports.utils';
import { NumberingService } from '../numbering/numbering.service';
import { DEFAULT_CLAIM_COMPONENT_CODE } from './input-preview.service';

const jsonValue = (value: unknown) =>
  JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;

const amount = (value: unknown) => Number(value ?? 0);

@Injectable()
export class PayrollExecutionService {
  constructor(
    private db: Database,
    private calculations: CalculationPreviewService,
    private numbering: NumberingService = new NumberingService(),
    private access: AccessService = new AccessService(db),
  ) {}

  /**
   * The caller as payroll staff: payslip.view through any scope except OWN.
   * Staff also see payslips hidden from employees (ADMINS_ONLY).
   */
  private staff(actor: Actor): Actor {
    return {
      ...actor,
      grants: actor.grants.filter((grant) => grant.scope !== 'OWN'),
    };
  }

  /** Employees see their own published payslip unless it is ADMINS_ONLY. */
  private ownPayslipVisible(actor: Actor, employeeId: string, snapshot?: any) {
    return (
      actor.employeeId === employeeId &&
      hasPermission(actor, 'payslip.view') &&
      snapshot?.payslipSettings?.employeeVisibility !== 'ADMINS_ONLY'
    );
  }

  private async leaveBalances(
    tx: Prisma.TransactionClient,
    companyId: string,
    employeeIds: string[],
    year: number,
  ) {
    const empty = () => ({
      annual: { available: 0, granted: 0, taken: 0, carriedForward: 0 },
      medical: { available: 0, granted: 0, taken: 0, carriedForward: 0 },
    });
    const result = new Map<string, ReturnType<typeof empty>>(
      employeeIds.map((employeeId) => [employeeId, empty()]),
    );
    if (!employeeIds.length) return result;
    const start = new Date(Date.UTC(year, 0, 1));
    const next = new Date(Date.UTC(year + 1, 0, 1));
    const policies = await tx.leavePolicy.findMany({
      where: {
        companyId,
        OR: [
          { code: { in: ['AL', 'ANNUAL', 'ML', 'MC', 'MEDICAL'] } },
          { name: { contains: 'annual', mode: 'insensitive' } },
          { name: { contains: 'medical', mode: 'insensitive' } },
        ],
      },
      select: { id: true, code: true, name: true },
    });
    if (!policies.length) return result;
    const policyIds = policies.map((policy) => policy.id);
    const [ledger, pending] = await Promise.all([
      tx.leaveLedger.findMany({
        where: {
          companyId,
          employeeId: { in: employeeIds },
          year,
          policyId: { in: policyIds },
        },
        select: { employeeId: true, policyId: true, days: true, kind: true },
      }),
      tx.leaveRequest.findMany({
        where: {
          companyId,
          employeeId: { in: employeeIds },
          policyId: { in: policyIds },
          paid: true,
          status: 'PENDING',
          startDate: { gte: start, lt: next },
        },
        select: { employeeId: true, policyId: true, days: true },
      }),
    ]);
    const decimal = (value: Prisma.Decimal | null | undefined) =>
      new Prisma.Decimal(value ?? 0);
    const codeOrName = (policy: (typeof policies)[number]) =>
      `${policy.code} ${policy.name}`.toUpperCase();
    const groups = {
      annual: new Set(
        policies
          .filter(
            (policy) =>
              codeOrName(policy).includes('ANNUAL') || policy.code === 'AL',
          )
          .map((policy) => policy.id),
      ),
      medical: new Set(
        policies
          .filter(
            (policy) =>
              codeOrName(policy).includes('MEDICAL') ||
              ['ML', 'MC'].includes(policy.code.toUpperCase()),
          )
          .map((policy) => policy.id),
      ),
    };
    const calculate = (employeeId: string, ids: Set<string>) => {
      const entries = ledger.filter(
        (row) => row.employeeId === employeeId && ids.has(row.policyId),
      );
      const held = pending
        .filter((row) => row.employeeId === employeeId && ids.has(row.policyId))
        .reduce(
          (sum, row) => sum.plus(decimal(row.days)),
          new Prisma.Decimal(0),
        );
      const balance = entries.reduce(
        (sum, row) => sum.plus(decimal(row.days)),
        new Prisma.Decimal(0),
      );
      const granted = entries.reduce(
        (sum, row) =>
          ['ACCRUAL', 'CARRY_FORWARD', 'ADJUSTMENT'].includes(row.kind) &&
          decimal(row.days).greaterThan(0)
            ? sum.plus(decimal(row.days))
            : sum,
        new Prisma.Decimal(0),
      );
      const taken = entries.reduce(
        (sum, row) =>
          row.kind === 'USAGE' ? sum.plus(decimal(row.days).abs()) : sum,
        new Prisma.Decimal(0),
      );
      const carriedForward = entries.reduce(
        (sum, row) =>
          row.kind === 'CARRY_FORWARD' && decimal(row.days).greaterThan(0)
            ? sum.plus(decimal(row.days))
            : sum,
        new Prisma.Decimal(0),
      );
      return {
        available: balance.minus(held).toNumber(),
        granted: granted.toNumber(),
        taken: taken.toNumber(),
        carriedForward: carriedForward.toNumber(),
      };
    };
    for (const employeeId of employeeIds) {
      result.set(employeeId, {
        annual: calculate(employeeId, groups.annual),
        medical: calculate(employeeId, groups.medical),
      });
    }
    return result;
  }

  private async run(tx: Prisma.TransactionClient, m: Membership, id: string) {
    const run = await tx.payrollRun.findUnique({
      where: { companyId_id: { companyId: m.companyId, id } },
    });
    if (!run) throw new NotFoundException();
    return run;
  }

  private executionResponse(
    run: {
      id: string;
      companyId: string;
      year: number;
      month: number;
      status: string;
    },
    employeeCount: number,
  ) {
    return {
      data: {
        id: run.id,
        companyId: run.companyId,
        year: run.year,
        month: run.month,
        status: run.status,
        employeeCount,
      },
    };
  }

  /**
   * Ties the claims, overtime and one-time commissions a calculation included
   * to this run, so no other run picks them up and paying this run marks them
   * PAID. Recurring commissions are not tied: they recur every month.
   */
  private async linkSources(
    tx: Prisma.TransactionClient,
    companyId: string,
    runId: string,
    snapshots: { snapshot: Prisma.InputJsonValue }[],
  ) {
    const ids = (
      key: 'claimSources' | 'overtimeSources' | 'commissionSources',
    ) =>
      [
        ...new Set(
          snapshots.flatMap((row) => {
            const sources = (row.snapshot as any)?.input?.[key];
            return Array.isArray(sources)
              ? sources.map((source: any) => source.id).filter(Boolean)
              : [];
          }),
        ),
      ] as string[];
    const claimIds = ids('claimSources');
    const overtimeIds = ids('overtimeSources');
    const commissionIds = ids('commissionSources');
    if (commissionIds.length)
      await tx.employeeCommission.updateMany({
        where: {
          companyId,
          id: { in: commissionIds },
          status: 'APPROVED',
          paymentMode: 'ONE_TIME',
        },
        data: { payrollRunId: runId },
      });
    if (claimIds.length) {
      await tx.claim.updateMany({
        where: {
          companyId,
          id: { in: claimIds },
          payrollComponentCode: null,
        },
        data: { payrollComponentCode: DEFAULT_CLAIM_COMPONENT_CODE },
      });
      await tx.claim.updateMany({
        where: { companyId, id: { in: claimIds }, status: 'APPROVED' },
        data: { payrollRunId: runId },
      });
    }
    if (overtimeIds.length)
      await tx.overtimeRequest.updateMany({
        where: { companyId, id: { in: overtimeIds }, status: 'APPROVED' },
        data: { payrollRunId: runId },
      });
  }

  /** Frees a reopened run's unpaid sources for the next calculation. */
  private async unlinkSources(
    tx: Prisma.TransactionClient,
    companyId: string,
    runId: string,
  ) {
    await tx.claim.updateMany({
      where: { companyId, payrollRunId: runId, status: 'APPROVED' },
      data: { payrollRunId: null },
    });
    await tx.overtimeRequest.updateMany({
      where: { companyId, payrollRunId: runId, status: 'APPROVED' },
      data: { payrollRunId: null },
    });
    await tx.employeeCommission.updateMany({
      where: { companyId, payrollRunId: runId, status: 'APPROVED' },
      data: { payrollRunId: null },
    });
  }

  async calculate(m: Membership, runId: string, d: CalculatePayrollDto) {
    return this.db.$transaction(
      async (tx) => {
        const run = await this.run(tx, m, runId);
        if (run.status !== 'DRAFT')
          fail(
            'INVALID_STATE',
            'Only a draft payroll run can be calculated.',
            409,
          );
        const employees = await tx.employee.findMany({
          where: payrollEmployeeWhere(m.companyId, run.year, run.month),
          include: { department: true, position: true },
          orderBy: [{ employeeNo: 'asc' }, { id: 'asc' }],
          take: 5001,
        });
        if (employees.length > 5000)
          fail(
            'PAYROLL_EMPLOYEE_LIMIT',
            'Payroll supports up to 5000 employees.',
          );
        if (!employees.length)
          fail(
            'PAYROLL_EMPLOYEES_REQUIRED',
            'No employees are eligible for this payroll run.',
          );
        const company = await tx.company.findUniqueOrThrow({
          where: { id: m.companyId },
        });
        const snapshots: {
          employeeId: string;
          gross: string;
          deductions: string;
          net: string;
          employerContributions: string;
          snapshot: Prisma.InputJsonValue;
        }[] = [];
        const leaveBalances = await this.leaveBalances(
          tx,
          m.companyId,
          employees.map((employee) => employee.id),
          run.year,
        );
        for (const employee of employees) {
          const result = await this.calculations.calculateInTransaction(
            tx,
            m,
            runId,
            employee.id,
            d as CalculationPreviewDto,
          );
          const calculation = result.data;
          snapshots.push({
            employeeId: employee.id,
            gross: calculation.totals.gross,
            deductions: calculation.totals.deductions,
            net: calculation.totals.net,
            employerContributions: calculation.totals.employerContributions,
            snapshot: jsonValue({
              version: 1,
              companyId: m.companyId,
              runId,
              year: run.year,
              month: run.month,
              company: {
                name: company.name,
                registrationNumber: company.registrationNo,
                llpNumber: company.llpNo,
                address: [
                  company.businessAddressLine1,
                  company.businessAddressLine2,
                  company.businessCity,
                  company.businessPostcode,
                  company.businessState,
                  company.businessCountry,
                ]
                  .filter(Boolean)
                  .join(', '),
              },
              employee: {
                id: employee.employeeNo,
                employeeId: employee.id,
                employeeNo: employee.employeeNo,
                name: employee.name,
                position: employee.position?.title ?? null,
                department: employee.department?.name ?? null,
                epfMembershipNumber: employee.epfEmployeeNo,
                gender: employee.gender,
                employmentType: employee.employmentType,
                paymentMethod: employee.paymentMethod,
                bank: employee.bank,
                bankAccount: employee.bankAccount,
              },
              input: calculation.input,
              leaveBalances: leaveBalances.get(employee.id),
              pcb: calculation.pcb,
              totals: calculation.totals,
              taxPeriod: calculation.taxPeriod,
              taxReview: calculation.taxReview,
            }),
          });
        }
        await tx.payrollEmployee.deleteMany({
          where: { companyId: m.companyId, runId },
        });
        await tx.payrollEmployee.createMany({
          data: snapshots.map((row) => ({
            companyId: m.companyId,
            runId,
            employeeId: row.employeeId,
            gross: row.gross,
            deductions: row.deductions,
            net: row.net,
            employerContributions: row.employerContributions,
            snapshot: row.snapshot,
          })),
        });
        await this.linkSources(tx, m.companyId, runId, snapshots);
        const updated = await tx.payrollRun.update({
          where: { companyId_id: { companyId: m.companyId, id: runId } },
          data: {
            status: 'CALCULATED',
            calculatedBy: m.userId,
            calculatedAt: new Date(),
          },
        });
        await audit(tx, m, 'PAYROLL_CALCULATED', runId);
        return this.executionResponse(updated, snapshots.length);
      },
      { isolationLevel: 'Serializable' },
    );
  }

  async approve(m: Membership, runId: string) {
    return this.db.$transaction(
      async (tx) => {
        const run = await this.run(tx, m, runId);
        if (run.status !== 'CALCULATED')
          fail(
            'INVALID_STATE',
            'Only a calculated payroll run can be approved.',
            409,
          );
        // Maker-checker: nobody approves a run they calculated. Owners are
        // exempt so a company with a single administrator can run payroll.
        // Runs calculated before calculatedBy existed have no maker.
        if (run.calculatedBy === m.userId && !m.isOwner)
          fail(
            'PAYROLL_SELF_APPROVAL',
            'Another administrator must approve a payroll run you calculated.',
            403,
          );
        const count = await tx.payrollEmployee.count({
          where: { companyId: m.companyId, runId },
        });
        if (!count)
          fail(
            'PAYROLL_NOT_CALCULATED',
            'Calculate payroll before approval.',
            409,
          );
        const updated = await tx.payrollRun.update({
          where: { companyId_id: { companyId: m.companyId, id: runId } },
          data: {
            status: 'APPROVED',
            approvedBy: m.userId,
            approvedAt: new Date(),
          },
        });
        await audit(tx, m, 'PAYROLL_APPROVED', runId);
        return this.executionResponse(updated, count);
      },
      { isolationLevel: 'Serializable' },
    );
  }

  async reopen(m: Membership, runId: string, d: PayrollReopenDto) {
    const reason = d.reason.trim();
    if (!reason) fail('REASON_REQUIRED', 'Provide a reopen reason.', 400);
    return this.db.$transaction(
      async (tx) => {
        const run = await this.run(tx, m, runId);
        if (!['CALCULATED', 'APPROVED'].includes(run.status))
          fail(
            'INVALID_STATE',
            'Only calculated or approved payroll runs can be reopened before publication.',
            409,
          );
        await tx.payrollEmployee.deleteMany({
          where: { companyId: m.companyId, runId },
        });
        await this.unlinkSources(tx, m.companyId, runId);
        const updated = await tx.payrollRun.update({
          where: { companyId_id: { companyId: m.companyId, id: runId } },
          data: {
            status: 'DRAFT',
            calculatedBy: null,
            calculatedAt: null,
            approvedBy: null,
            approvedAt: null,
          },
        });
        await audit(tx, m, 'PAYROLL_REOPENED', runId, { reason });
        return this.executionResponse(updated, 0);
      },
      { isolationLevel: 'Serializable' },
    );
  }

  async publish(m: Membership, runId: string) {
    return this.db.$transaction(
      async (tx) => {
        const run = await this.run(tx, m, runId);
        if (run.status !== 'APPROVED')
          fail(
            'INVALID_STATE',
            'Only an approved payroll run can be published.',
            409,
          );
        const rows = await tx.payrollEmployee.findMany({
          where: { companyId: m.companyId, runId },
          include: { employee: true },
        });
        if (!rows.length)
          fail(
            'PAYROLL_NOT_CALCULATED',
            'Calculate payroll before publication.',
            409,
          );
        const payslipSettings = await tx.payslipSettings.findUnique({
          where: { companyId: m.companyId },
        });
        const snapshotPayrollSettings = run.settingsSnapshot as Record<
          string,
          any
        > | null;
        const payrollSettings =
          snapshotPayrollSettings?.payslipNumberFormat !== undefined
            ? snapshotPayrollSettings
            : await tx.payrollSettings.findUnique({
                where: { companyId: m.companyId },
              });
        const memberships = await tx.membership.findMany({
          where: {
            companyId: m.companyId,
            active: true,
            employeeId: { in: rows.map((row) => row.employeeId) },
          },
          select: { employeeId: true, userId: true },
        });
        const userByEmployee = new Map(
          memberships
            .filter((membership) => membership.employeeId)
            .map((membership) => [membership.employeeId!, membership.userId]),
        );
        const format =
          payrollSettings?.payslipNumberFormat ??
          'PAY-{YYYY}-{MM}-{EMPLOYEE_ID}';
        const publishedAt = new Date();
        for (const row of rows) {
          const number = await this.numbering.generate({
            tx,
            companyId: m.companyId,
            counterType: 'PAYSLIP',
            format,
            tokens: {
              YYYY: run.year,
              MM: String(run.month).padStart(2, '0'),
              EMPLOYEE_ID: row.employee.employeeNo,
              EMPLOYEE_NO: row.employee.employeeNo,
            },
          });
          await tx.payrollEmployee.update({
            where: {
              companyId_runId_employeeId: {
                companyId: m.companyId,
                runId,
                employeeId: row.employeeId,
              },
            },
            data: {
              payslipNumber: number,
              publishedAt,
              snapshot: jsonValue({
                ...(row.snapshot as Record<string, unknown>),
                payslipSettings: payslipSettings
                  ? {
                      pageSize: payslipSettings.pageSize,
                      pageOrientation: payslipSettings.pageOrientation,
                      pdfFilenameFormat: payslipSettings.pdfFilenameFormat,
                      passwordProtectedPdf:
                        payslipSettings.passwordProtectedPdf,
                      employeeVisibility: payslipSettings.employeeVisibility,
                      notifyEmployees: payslipSettings.notifyEmployees,
                      employeeDetails: payslipSettings.employeeDetails,
                      departmentAndPosition:
                        payslipSettings.departmentAndPosition,
                      employmentType: payslipSettings.employmentType,
                      payPeriodAndPaymentDate:
                        payslipSettings.payPeriodAndPaymentDate,
                      salaryAndEarnings: payslipSettings.salaryAndEarnings,
                      itemizedDeductions: payslipSettings.itemizedDeductions,
                      employerContributions:
                        payslipSettings.employerContributions,
                      yearToDateTotals: payslipSettings.yearToDateTotals,
                      leaveBalance: payslipSettings.leaveBalance,
                      employeeExpensesList:
                        payslipSettings.employeeExpensesList,
                      dailyAttendanceRecord:
                        payslipSettings.dailyAttendanceRecord,
                      leaveList: payslipSettings.leaveList,
                      bankAccountDetails: payslipSettings.bankAccountDetails,
                      maskBankAccountNumber:
                        payslipSettings.maskBankAccountNumber,
                      displayFooterMessage:
                        payslipSettings.displayFooterMessage,
                      footerText: payslipSettings.footerText,
                    }
                  : null,
              }),
            },
          });
          const userId = userByEmployee.get(row.employeeId);
          if (payslipSettings?.notifyEmployees !== false && userId)
            await createNotificationInTransaction(tx, {
              companyId: m.companyId,
              userId,
              kind: 'PAYSLIP_PUBLISHED',
              title: 'Payslip published',
              message: `Your ${run.year}-${String(run.month).padStart(2, '0')} payslip is ready to view.`,
              dedupeKey: `PAYSLIP_PUBLISHED:${run.id}:${row.employeeId}`,
              sourceType: 'PAYROLL_RUN',
              sourceId: run.id,
              payload: {
                runId: run.id,
                employeeId: row.employeeId,
                payslipNumber: number,
              },
            });
        }
        const updated = await tx.payrollRun.update({
          where: { companyId_id: { companyId: m.companyId, id: runId } },
          data: { status: 'PUBLISHED', publishedAt },
        });
        await audit(tx, m, 'PAYROLL_PUBLISHED', runId);
        return this.executionResponse(updated, rows.length);
      },
      { isolationLevel: 'Serializable' },
    );
  }

  async pay(m: Membership, runId: string, d: PayrollPaymentDto) {
    if (!d.paymentReference.trim())
      fail('PAYMENT_REFERENCE_REQUIRED', 'Provide a payment reference.', 400);
    return this.db.$transaction(
      async (tx) => {
        const run = await this.run(tx, m, runId);
        if (run.status !== 'PUBLISHED')
          fail(
            'INVALID_STATE',
            'Only a published payroll run can be paid.',
            409,
          );
        const payrollEmployees = await tx.payrollEmployee.findMany({
          where: { companyId: m.companyId, runId },
          select: { snapshot: true },
        });
        const commissionIds = [
          ...new Set(
            payrollEmployees.flatMap((row) => {
              const sources = (row.snapshot as any)?.input?.commissionSources;
              return Array.isArray(sources)
                ? sources.map((source: any) => source.id).filter(Boolean)
                : [];
            }),
          ),
        ];
        const paidAt = d.paymentDate ? dateOnly(d.paymentDate) : new Date();
        await tx.claim.updateMany({
          where: {
            companyId: m.companyId,
            payrollRunId: runId,
            paymentMethod: 'PAYROLL',
            status: 'APPROVED',
          },
          data: {
            status: 'PAID',
            paymentDate: paidAt,
            paymentReference: d.paymentReference.trim(),
          },
        });
        // Settle the one-time commissions this run's snapshots paid out,
        // including ones carried over from earlier months. Recurring
        // commissions stay APPROVED for later months.
        if (commissionIds.length)
          await tx.employeeCommission.updateMany({
            where: {
              companyId: m.companyId,
              id: { in: commissionIds },
              status: 'APPROVED',
              paymentMode: 'ONE_TIME',
            },
            data: { status: 'PAID', paidAt, payrollRunId: runId },
          });
        await tx.overtimeRequest.updateMany({
          where: {
            companyId: m.companyId,
            payrollRunId: runId,
            status: 'APPROVED',
          },
          data: { status: 'PAID' },
        });
        const updated = await tx.payrollRun.update({
          where: { companyId_id: { companyId: m.companyId, id: runId } },
          data: {
            status: 'PAID',
            paidAt,
            paymentReference: d.paymentReference.trim(),
          },
        });
        await audit(tx, m, 'PAYROLL_PAID', runId);
        return this.executionResponse(updated, payrollEmployees.length);
      },
      { isolationLevel: 'Serializable' },
    );
  }

  private async canReadPayslip(
    actor: Actor,
    employeeId: string,
    snapshot?: any,
  ) {
    if (this.ownPayslipVisible(actor, employeeId, snapshot)) return;
    if (await this.access.canFor(this.staff(actor), 'payslip.view', employeeId))
      return;
    throw new NotFoundException();
  }

  private payslipData(row: any, run: any) {
    const snapshot = row.snapshot as any;
    const settings = snapshot.payslipSettings ?? {};
    const visible = (key: string, fallback = true) =>
      typeof settings[key] === 'boolean' ? settings[key] : fallback;
    const lines = snapshot.totals.lines ?? [];
    const statutory = snapshot.totals.statutory ?? [];
    const lineAmount = (code: string, kind?: string) =>
      lines
        .filter(
          (line: any) => line.code === code && (!kind || line.kind === kind),
        )
        .reduce((sum: number, line: any) => sum + amount(line.amount), 0);
    const sourceAmount = (sourceType: string) =>
      lines
        .filter(
          (line: any) =>
            line.source?.type === sourceType && line.kind === 'EARNING',
        )
        .reduce((sum: number, line: any) => sum + amount(line.amount), 0);
    const contribution = (
      scheme: string,
      field: 'employeeDeduction' | 'employerCost',
    ) => amount(statutory.find((row: any) => row.scheme === scheme)?.[field]);
    const componentDeductions = lines
      .filter((line: any) => line.kind === 'DEDUCTION')
      .reduce((sum: number, line: any) => sum + amount(line.amount), 0);
    const unpaidLeave = lineAmount('UNPAID_LEAVE', 'DEDUCTION');
    const advance = lineAmount('ADVANCE', 'DEDUCTION');
    const other = componentDeductions - unpaidLeave - advance;
    const leaveReferences =
      snapshot.input.salaryTrace?.unpaidSources?.map(
        (source: any) => source.sourceId,
      ) ?? [];
    const claimReferences =
      snapshot.input.claimSources?.map((source: any) => source.id) ?? [];
    const commissionReferences =
      snapshot.input.commissionSources?.map((source: any) => source.id) ?? [];
    const employee = { ...(snapshot.employee ?? {}) };
    if (!visible('departmentAndPosition')) {
      employee.department = null;
      employee.position = null;
    }
    if (!visible('employmentType')) employee.employmentType = null;
    if (!visible('bankAccountDetails', false)) {
      employee.bank = null;
      employee.bankAccount = null;
    } else if (employee.bankAccount && visible('maskBankAccountNumber', true)) {
      const account = String(employee.bankAccount);
      employee.bankAccount =
        account.length > 4
          ? '*'.repeat(account.length - 4) + account.slice(-4)
          : account;
    }
    const earnings = {
      basicPay: lineAmount('BASIC', 'EARNING'),
      unpaidLeave,
      overtime: sourceAmount('OVERTIME'),
      allowance: sourceAmount('CLAIM'),
      bonus: lineAmount('BONUS', 'EARNING'),
      commissions: sourceAmount('COMMISSION'),
      commissionItems: (snapshot.input.commissionSources ?? []).map(
        (source: any) => ({
          ...source,
          amount: amount(source.amount),
        }),
      ),
      grossPay: amount(snapshot.totals.gross),
    };
    const deductions = {
      epf: contribution('EPF', 'employeeDeduction'),
      socso: contribution('SOCSO', 'employeeDeduction'),
      lindungan24Jam: contribution('LINDUNG_24_JAM', 'employeeDeduction'),
      eis: contribution('EIS', 'employeeDeduction'),
      pcb: contribution('PCB', 'employeeDeduction'),
      advance,
      other: Math.max(0, other),
      total: amount(snapshot.totals.deductions),
    };
    return {
      employeeId: row.employeeId,
      period: visible('payPeriodAndPaymentDate')
        ? `${run.year}-${String(run.month).padStart(2, '0')}`
        : null,
      status: run.status === 'PAID' ? 'Paid' : 'Published',
      payslipNumber: row.payslipNumber,
      leaveReferences,
      claimReferences,
      commissionReferences,
      company: snapshot.company,
      employee: visible('employeeDetails') ? employee : { id: employee.id },
      leaveBalances: visible('leaveBalance')
        ? (snapshot.leaveBalances ?? {
            annual: { available: 0, granted: 0, taken: 0, carriedForward: 0 },
            medical: { available: 0, granted: 0, taken: 0, carriedForward: 0 },
          })
        : null,
      earnings: visible('salaryAndEarnings') ? earnings : null,
      deductions: visible('itemizedDeductions') ? deductions : null,
      employerContributions: visible('employerContributions')
        ? {
            epf: contribution('EPF', 'employerCost'),
            socso: contribution('SOCSO', 'employerCost'),
            eis: contribution('EIS', 'employerCost'),
          }
        : null,
      contributionBases: {
        epf: amount(snapshot.totals.bases?.EPF),
        perkeso: amount(snapshot.totals.bases?.SOCSO),
      },
      netPay: amount(snapshot.totals.net),
      paymentMethod: snapshot.employee?.paymentMethod ?? null,
      payslipSettings: settings,
      footerMessage: visible('displayFooterMessage', false)
        ? (settings.footerText ?? '')
        : null,
    };
  }

  async register(m: Membership, runId: string, q: PayrollRegisterQueryDto) {
    return this.db.$transaction(async (tx) => {
      const run = await this.run(tx, m, runId);
      if (run.status === 'DRAFT')
        return paginated([], 0, q, {
          runId: run.id,
          year: run.year,
          month: run.month,
          status: run.status,
          calculated: false,
        });
      const search = q.search?.trim();
      const employeeWhere: Prisma.EmployeeWhereInput = {
        ...(q.departmentIds?.length
          ? { departmentId: { in: q.departmentIds } }
          : {}),
        ...(search
          ? {
              OR: [
                { employeeNo: { contains: search, mode: 'insensitive' } },
                { name: { contains: search, mode: 'insensitive' } },
              ],
            }
          : {}),
      };
      const where: Prisma.PayrollEmployeeWhereInput = {
        companyId: m.companyId,
        runId,
        ...(Object.keys(employeeWhere).length
          ? { employee: employeeWhere }
          : {}),
      };
      const [rows, total] = await Promise.all([
        tx.payrollEmployee.findMany({
          where,
          include: {
            employee: {
              include: {
                department: true,
                position: true,
              },
            },
          },
          orderBy: { employee: { employeeNo: 'asc' } },
          skip: (q.page - 1) * q.pageSize,
          take: q.pageSize,
        }),
        tx.payrollEmployee.count({ where }),
      ]);
      const data = rows.map((row) => {
        const full = this.payslipData(
          {
            ...row,
            snapshot: {
              ...(row.snapshot as any),
              payslipSettings: {},
            },
          },
          run,
        ) as any;
        return {
          employeeId: row.employeeId,
          employeeNo: row.employee.employeeNo,
          employee: row.employee.name,
          departmentId: row.employee.department?.id ?? null,
          department: row.employee.department?.name ?? null,
          positionId: row.employee.position?.id ?? null,
          position: row.employee.position?.title ?? null,
          status: run.status,
          payslipNumber: row.payslipNumber,
          basicPay: full.earnings?.basicPay ?? 0,
          overtime: full.earnings?.overtime ?? 0,
          deduction: full.deductions?.total ?? 0,
          allowance: full.earnings?.allowance ?? 0,
          bonus: full.earnings?.bonus ?? 0,
          commission: full.earnings?.commissions ?? 0,
          grossPay: full.earnings?.grossPay ?? Number(row.gross),
          epf: full.deductions?.epf ?? 0,
          epfEmployer: full.employerContributions?.epf ?? 0,
          socso: full.deductions?.socso ?? 0,
          socsoEmployer: full.employerContributions?.socso ?? 0,
          lindungan24Jam: full.deductions?.lindungan24Jam ?? 0,
          eis: full.deductions?.eis ?? 0,
          eisEmployer: full.employerContributions?.eis ?? 0,
          pcb: full.deductions?.pcb ?? 0,
          advance: full.deductions?.advance ?? 0,
          netPay: full.netPay,
        };
      });
      return paginated(data, total, q, {
        runId: run.id,
        year: run.year,
        month: run.month,
        status: run.status,
        calculated: true,
      });
    });
  }

  async registerCsv(m: Membership, runId: string, q: PayrollRegisterQueryDto) {
    const result = await this.register(m, runId, {
      ...q,
      page: 1,
      pageSize: 5000,
    });
    if (result.meta.total > 5000)
      fail('EXPORT_TOO_LARGE', 'Narrow the payroll register filters.', 400);
    await audit(this.db, m, 'PAYROLL_REGISTER_EXPORTED', runId, {
      schemaVersion: 'payroll-register-v1',
      total: result.meta.total,
      search: q.search ?? null,
      departmentIds: q.departmentIds ?? [],
    });
    return {
      filename: `payroll-register-${result.meta.year}-${String(result.meta.month).padStart(2, '0')}.csv`,
      content: csv(
        [
          'Employee number',
          'Employee',
          'Department',
          'Position',
          'Status',
          'Payslip number',
          'Basic pay',
          'Overtime',
          'Deduction',
          'Allowance',
          'Bonus',
          'Commission',
          'Gross pay',
          'EPF',
          'EPF employer',
          'SOCSO',
          'SOCSO employer',
          'LINDUNG 24 Jam',
          'EIS',
          'EIS employer',
          'PCB',
          'Advance',
          'Net pay',
        ],
        result.data.map((row: any) => [
          row.employeeNo,
          row.employee,
          row.department,
          row.position,
          row.status,
          row.payslipNumber,
          row.basicPay,
          row.overtime,
          row.deduction,
          row.allowance,
          row.bonus,
          row.commission,
          row.grossPay,
          row.epf,
          row.epfEmployer,
          row.socso,
          row.socsoEmployer,
          row.lindungan24Jam,
          row.eis,
          row.eisEmployer,
          row.pcb,
          row.advance,
          row.netPay,
        ]),
      ),
    };
  }

  /** Published payslips of the run that the caller's payslip.view reaches. */
  async payslips(m: Membership, actor: Actor, runId: string, q: PageDto) {
    const staffScope = await this.access.coverage(
      this.staff(actor),
      'payslip.view',
    );
    const reach = await this.access.employeeWhere(actor, 'payslip.view');
    return this.db.$transaction(async (tx) => {
      const run = await this.run(tx, m, runId);
      if (!['PUBLISHED', 'PAID'].includes(run.status))
        fail(
          'PAYSLIPS_NOT_PUBLISHED',
          'Payslips are available after publication.',
          409,
        );
      const where: Prisma.PayrollEmployeeWhereInput = {
        companyId: m.companyId,
        runId,
        employee: { is: reach },
      };
      const [rows, total] = await Promise.all([
        tx.payrollEmployee.findMany({
          where,
          include: { employee: true },
          orderBy: { employee: { employeeNo: 'asc' } },
          skip: (q.page - 1) * q.pageSize,
          take: q.pageSize,
        }),
        tx.payrollEmployee.count({ where }),
      ]);
      const visibleRows = rows.filter(
        (row) =>
          covers(staffScope, row.employee) ||
          this.ownPayslipVisible(actor, row.employeeId, row.snapshot),
      );
      return paginated(
        visibleRows.map((row) => this.payslipData(row, run)),
        total - (rows.length - visibleRows.length),
        q,
      );
    });
  }

  async payslip(
    m: Membership,
    actor: Actor,
    runId: string,
    employeeId: string,
  ) {
    await this.canReadPayslip(actor, employeeId);
    const result = await this.db.$transaction(async (tx) => {
      const run = await this.run(tx, m, runId);
      if (!['PUBLISHED', 'PAID'].includes(run.status))
        fail(
          'PAYSLIPS_NOT_PUBLISHED',
          'Payslips are available after publication.',
          409,
        );
      const row = await tx.payrollEmployee.findUnique({
        where: {
          companyId_runId_employeeId: {
            companyId: m.companyId,
            runId,
            employeeId,
          },
        },
        include: { employee: true },
      });
      if (!row) throw new NotFoundException();
      await this.canReadPayslip(actor, employeeId, row.snapshot);
      return { data: this.payslipData(row, run) };
    });
    return result;
  }

  async payslipPdf(
    m: Membership,
    actor: Actor,
    runId: string,
    employeeId: string,
  ) {
    await this.canReadPayslip(actor, employeeId);
    return this.db.$transaction(async (tx) => {
      const run = await this.run(tx, m, runId);
      if (!['PUBLISHED', 'PAID'].includes(run.status))
        fail(
          'PAYSLIPS_NOT_PUBLISHED',
          'Payslips are available after publication.',
          409,
        );
      const row = await tx.payrollEmployee.findUnique({
        where: {
          companyId_runId_employeeId: {
            companyId: m.companyId,
            runId,
            employeeId,
          },
        },
        include: { employee: true },
      });
      if (!row) throw new NotFoundException();
      await this.canReadPayslip(actor, employeeId, row.snapshot);
      const document = this.payslipData(row, run);
      if (document.payslipSettings?.passwordProtectedPdf)
        fail(
          'PDF_PASSWORD_PROTECTION_UNSUPPORTED',
          'Password-protected payslip PDF generation is not configured.',
          409,
        );
      const settings = document.payslipSettings ?? {};
      const employeeNo = row.employee.employeeNo;
      const format =
        settings.pdfFilenameFormat ?? '{EMPLOYEE_ID}-{YYYY}-{MM}-payslip';
      const filename =
        format
          .replaceAll('{YYYY}', String(run.year))
          .replaceAll('{MM}', String(run.month).padStart(2, '0'))
          .replaceAll('{EMPLOYEE_ID}', employeeNo)
          .replace(/[^a-zA-Z0-9._-]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 150) || `${employeeNo}-${run.year}-${run.month}-payslip`;
      const bytes = renderPayslipPdf(document);
      await audit(tx, m, 'PAYSLIP_DOWNLOADED', runId, {
        employeeId,
        payslipNumber: row.payslipNumber,
      });
      return { filename: `${filename}.pdf`, bytes };
    });
  }
}
