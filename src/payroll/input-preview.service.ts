import { HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { Membership, Prisma } from '@prisma/client';
import { Database } from '../database.module';
import {
  employedUntil,
  isPayrollEligible,
  lastEmploymentDate,
} from './payroll-eligibility';
import { fail } from '../common/domain';
import {
  assemblePayrollInputs,
  PayrollInclusionSettings,
} from './input-assembly';
import { resolveUnpaidDays } from './leave-inputs';
import { resolveContributions } from './contribution-resolver';
import { allocateEpfForPcb } from './epf-allocation';
import { resolveTaxYtd } from './tax-ytd';
import { settingsForRun } from './run-settings';

/** Earning component used for a PAYROLL claim that has no component code. */
export const DEFAULT_CLAIM_COMPONENT_CODE = 'CLAIM';

@Injectable()
export class InputPreviewService {
  constructor(private db: Database) {}
  async preview(m: Membership, runId: string, employeeId: string) {
    return this.db.$transaction(
      (tx) => this.resolve(tx, m, runId, employeeId),
      { isolationLevel: 'RepeatableRead' },
    );
  }

  async resolve(
    tx: Prisma.TransactionClient,
    m: Membership,
    runId: string,
    employeeId: string,
  ) {
    const run = await tx.payrollRun.findUnique({
      where: { companyId_id: { companyId: m.companyId, id: runId } },
    });
    if (!run) throw new NotFoundException();
    if (run.status !== 'DRAFT')
      fail(
        'INVALID_STATE',
        'Live input preview is available only for draft runs.',
        409,
      );
    const start = new Date(Date.UTC(run.year, run.month - 1, 1)),
      next = new Date(Date.UTC(run.year, run.month, 1));
    const employee = await tx.employee.findUnique({
      where: { companyId_id: { companyId: m.companyId, id: employeeId } },
      include: {
        salaries: {
          where: {
            effectiveFrom: { lt: next },
            OR: [{ effectiveTo: null }, { effectiveTo: { gt: start } }],
          },
        },
      },
    });
    if (!employee) throw new NotFoundException();
    if (!isPayrollEligible(employee, run.year, run.month))
      fail(
        'EMPLOYEE_NOT_ELIGIBLE',
        'Employee is not employed during this payroll period.',
      );
    const definitions = await tx.payrollComponentDefinition.findMany({
      where: { companyId: m.companyId, effectiveFrom: { lte: start } },
      distinct: ['code'],
      orderBy: [{ code: 'asc' }, { revision: 'desc' }],
    });
    const manualInputs = await tx.payrollInput.findMany({
      where: { companyId: m.companyId, runId, employeeId, voidedAt: null },
      orderBy: { id: 'asc' },
      take: 501,
    });
    if (manualInputs.length > 500)
      fail('PAYROLL_INPUT_LIMIT', 'Too many manual payroll inputs.');
    const leave = await tx.leaveRequest.findMany({
      where: {
        companyId: m.companyId,
        employeeId,
        paid: false,
        status: 'APPROVED',
        startDate: { lt: next },
        endDate: { gte: start },
      },
      take: 367,
    });
    if (leave.length > 366)
      fail('PAYROLL_INPUT_LIMIT', 'Too many overlapping leave inputs.');
    const overtimeSettings = await settingsForRun(tx, run, m.companyId);
    const includeClaims = overtimeSettings?.includeClaimsAndAllowance ?? true;
    const includeCommissions =
      overtimeSettings?.includeCommissionAndIncentives ?? true;
    const includeOvertime =
      (overtimeSettings?.includeOvertime ?? true) && employee.includeOvertime;
    // Approved PAYROLL claims dated on or before the month end join the month's
    // payroll automatically, unless another run has already taken them.
    const claims = includeClaims
      ? (
          await tx.claim.findMany({
            where: {
              companyId: m.companyId,
              employeeId,
              status: 'APPROVED',
              paymentMethod: 'PAYROLL',
              date: { lt: next },
              OR: [{ payrollRunId: null }, { payrollRunId: runId }],
            },
            orderBy: { id: 'asc' },
            take: 401,
          })
        ).map((claim) => ({
          ...claim,
          payrollRunId: runId,
          payrollComponentCode:
            claim.payrollComponentCode ?? DEFAULT_CLAIM_COMPONENT_CODE,
        }))
      : [];
    if (claims.length > 400)
      fail('PAYROLL_INPUT_LIMIT', 'Too many payroll claims for this period.');
    const commissions = !includeCommissions ? [] : await tx.employeeCommission.findMany({
      where: {
        companyId: m.companyId,
        employeeId,
        status: 'APPROVED',
        OR: [
          // One-time commissions carry over: an earlier month's commission
          // that no run has taken yet joins this run.
          {
            paymentMode: 'ONE_TIME',
            effectiveFrom: { lt: next },
            OR: [{ payrollRunId: null }, { payrollRunId: runId }],
          },
          {
            paymentMode: 'RECURRING',
            effectiveFrom: { lt: next },
            OR: [{ effectiveTo: null }, { effectiveTo: { gte: start } }],
          },
        ],
      },
      orderBy: { id: 'asc' },
      take: 101,
    });
    if (commissions.length > 100)
      fail('PAYROLL_INPUT_LIMIT', 'Too many commission records for this payroll period.');
    // Approved overtime worked up to this month joins the run automatically,
    // carrying over from earlier months, unless another run has taken it.
    const overtime = !includeOvertime
      ? []
      : await tx.overtimeRequest.findMany({
          where: {
            companyId: m.companyId,
            employeeId,
            status: 'APPROVED',
            overtimeDate: { gte: employee.joinedDate, lt: next },
            OR: [{ payrollRunId: null }, { payrollRunId: runId }],
          },
          orderBy: { id: 'asc' },
          take: 101,
        });
    if (overtime.length > 100)
      fail('PAYROLL_INPUT_LIMIT', 'Too many overtime requests for this period.');
    // Carried-over overtime is priced with the salary in force on its own date.
    const earliestOvertime = overtime.reduce<Date | null>(
      (earliest, request) =>
        !earliest || request.overtimeDate < earliest
          ? request.overtimeDate
          : earliest,
      null,
    );
    const overtimeSalaries =
      earliestOvertime && earliestOvertime < start
        ? await tx.salaryHistory.findMany({
            where: {
              companyId: m.companyId,
              employeeId,
              effectiveFrom: { lt: next },
              OR: [
                { effectiveTo: null },
                { effectiveTo: { gt: earliestOvertime } },
              ],
            },
          })
        : employee.salaries;
    const payrollPolicy: PayrollInclusionSettings = {
      includeBasicSalary: overtimeSettings?.includeBasicSalary ?? true,
      includeOvertime: overtimeSettings?.includeOvertime ?? true,
      includeClaimsAndAllowance:
        overtimeSettings?.includeClaimsAndAllowance ?? true,
      includeBonus: overtimeSettings?.includeBonus ?? true,
      includeCommissionAndIncentives:
        overtimeSettings?.includeCommissionAndIncentives ?? true,
      includeEpf: overtimeSettings?.includeEpf ?? true,
      includeSocso: overtimeSettings?.includeSocso ?? true,
      includeEis: overtimeSettings?.includeEis ?? true,
      includePcb: overtimeSettings?.includePcb ?? true,
      // Keep the legacy no-settings behavior (all catalog schemes resolved);
      // an explicitly saved false still disables HRD for that company.
      includeHrdCorpLevy: overtimeSettings?.includeHrdCorpLevy ?? true,
      salaryProrationMethod:
        overtimeSettings?.salaryProrationMethod ?? 'CALENDAR_DAYS',
    };
    const result = assemblePayrollInputs({
      claims,
      commissions,
      companyId: m.companyId,
      runId,
      employeeId,
      definitions,
      manualInputs,
      overtime,
      employeeOvertime: {
        includeOvertime: employee.includeOvertime,
        overtimeCalculationBasis: employee.overtimeCalculationBasis,
        overtimeHourlyRate: employee.overtimeHourlyRate,
      },
      overtimeSettings,
      overtimeSalaries: overtimeSalaries.map((s) => ({
        amount: s.amount.toFixed(2),
        effectiveFrom: s.effectiveFrom.toISOString().slice(0, 10),
        effectiveTo: s.effectiveTo?.toISOString().slice(0, 10),
      })),
      payrollSettings: payrollPolicy,
      salary: {
        year: run.year,
        month: run.month,
        prorationMethod: payrollPolicy.salaryProrationMethod as
          'CALENDAR_DAYS' | 'FIXED_26_DAYS' | 'WORKING_DAYS',
        joinedDate: employee.joinedDate.toISOString().slice(0, 10),
        lastEmploymentDate: lastEmploymentDate(employee),
        salaries: employee.salaries.map((s) => ({
          id: s.id,
          amount: s.amount.toFixed(2),
          effectiveFrom: s.effectiveFrom.toISOString().slice(0, 10),
          effectiveTo: s.effectiveTo?.toISOString().slice(0, 10),
        })),
        unpaidDays: resolveUnpaidDays(
          leave,
          start,
          employedUntil(employee, next),
        ),
      },
    });
    const profiles = await tx.employeePayrollProfileVersion.findMany({
      where: {
        companyId: m.companyId,
        employeeId,
        effectiveFrom: { lte: start },
      },
      orderBy: [{ effectiveFrom: 'desc' }, { revision: 'desc' }],
      take: 1,
    });
    const rulesets = await tx.statutoryRuleset.findMany({
      where: {
        companyId: m.companyId,
        active: true,
        scheme: { not: 'PCB' },
        effectiveFrom: { lt: next },
        OR: [{ effectiveTo: null }, { effectiveTo: { gte: start } }],
      },
    });
    const enabledSchemes = [
      ...(payrollPolicy.includeEpf ? (['EPF'] as const) : []),
      ...(payrollPolicy.includeSocso ? (['SOCSO'] as const) : []),
      ...(payrollPolicy.includeEis ? (['EIS'] as const) : []),
      'LINDUNG_24_JAM' as const,
      ...(payrollPolicy.includeHrdCorpLevy ? (['HRD'] as const) : []),
    ];
    const contributionPreview = resolveContributions({
      companyId: m.companyId,
      employeeId,
      year: run.year,
      month: run.month,
      bases: result.bases,
      profiles,
      rulesets,
      enabledSchemes,
    });
    const taxOpening = await tx.employeeTaxOpening.findFirst({
      where: {
        companyId: m.companyId,
        employeeId,
        year: run.year,
        effectiveMonth: { lte: run.month },
      },
      orderBy: [{ effectiveMonth: 'desc' }, { revision: 'desc' }],
    });
    const taxFamily = await tx.employeeTaxFamily.findFirst({
      where: {
        companyId: m.companyId,
        employeeId,
        year: run.year,
        effectiveMonth: { lte: run.month },
      },
      orderBy: [{ effectiveMonth: 'desc' }, { revision: 'desc' }],
    });
    const taxExpenses = await tx.employeeTaxExpenses.findFirst({
      where: {
        companyId: m.companyId,
        employeeId,
        year: run.year,
        effectiveMonth: { lte: run.month },
      },
      orderBy: [{ effectiveMonth: 'desc' }, { revision: 'desc' }],
    });
    let epfAllocation: ReturnType<typeof allocateEpfForPcb> | null = null;
    let epfAllocationIssue: { code: string; message: string } | null = null;
    const epf = contributionPreview.contributions.find(
      (c) => c.scheme === 'EPF',
    );
    if (epf) {
      try {
        epfAllocation = allocateEpfForPcb(result.lines, epf.parameters);
      } catch (error) {
        if (!(error instanceof HttpException)) throw error;
        epfAllocationIssue = error.getResponse() as {
          code: string;
          message: string;
        };
      }
    } else if (payrollPolicy.includePcb)
      epfAllocationIssue = {
        code: 'EPF_RULESET_REQUIRED',
        message:
          'Resolve EPF contribution rules before allocating its employee share.',
      };
    const priorRuns = await tx.payrollRun.findMany({
      where: {
        companyId: m.companyId,
        year: run.year,
        month: { lt: run.month },
      },
      include: {
        employees: { where: { companyId: m.companyId, employeeId } },
      },
      orderBy: { month: 'asc' },
    });
    const taxYtd = resolveTaxYtd({
      companyId: m.companyId,
      employeeId,
      year: run.year,
      month: run.month,
      joinedDate: employee.joinedDate,
      runs: priorRuns,
    });
    return {
      data: {
        runId,
        employeeId,
        year: run.year,
        month: run.month,
        pcbCategory: profiles[0]?.pcbCategory ?? null,
        ...result,
        contributionPreview,
        taxOpening,
        taxFamily,
        taxExpenses,
        payrollSettings: payrollPolicy,
        taxYtd,
        epfAllocation,
        epfAllocationIssue,
        complete: false,
        limitations: [
          'Contribution preview excludes PCB. Final net pay is not calculated; profile eligibility still requires reviewed declarations.',
          'Approved PAYROLL claims, one-time commissions and overtime up to this month that no other run has taken are included automatically; recurring allowances are not.',
        ],
      },
    };
  }
}
