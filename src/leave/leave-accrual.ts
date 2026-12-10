import { dateOnly, localDate } from '../common/domain';
import { Prisma } from '@prisma/client';
import { normalizeLeavePolicyCode } from './leave-policy-code';

type Policy = {
  code?: string;
  active?: boolean;
  defaultEntitlement: Prisma.Decimal | null;
  serviceEntitlementTiers: Prisma.JsonValue | null;
  entitlementCalculationMethod: string;
  entitlementGrantMethod: string;
  leaveYear?: string;
  eligibility: string;
  carryForwardPolicy: string;
  maximumCarryForward: Prisma.Decimal | null;
  allowEmployeeSpecificSettings?: boolean;
  effectiveFrom?: Date | null;
  effectiveTo?: Date | null;
};

type Employee = {
  id?: string;
  joinedDate: Date;
  resignationDate: Date | null;
  employmentType: string | null;
  employmentStatus: string | null;
  active: boolean;
  leavePolicyCodes?: Prisma.JsonValue | null;
  leaveEntitlementOverrides?: Prisma.JsonValue | null;
  leaveServiceEntitlementTiers?: Prisma.JsonValue | null;
  medicalLeaveEntitlement?: Prisma.Decimal | null;
  medicalLeavePeriod?: string | null;
};

const dayMs = 86_400_000;

function dateAtYear(date: Date, year: number) {
  const month = date.getUTCMonth();
  const day = date.getUTCDate();
  const candidate = new Date(Date.UTC(year, month, day));
  // A February 29 join date uses February 28 in non-leap years.
  if (candidate.getUTCMonth() !== month) return new Date(Date.UTC(year, 1, 28));
  return candidate;
}

export function completedServiceYears(joinedDate: Date, asOf: Date) {
  let years = asOf.getUTCFullYear() - joinedDate.getUTCFullYear();
  if (asOf < dateAtYear(joinedDate, asOf.getUTCFullYear())) years -= 1;
  return Math.max(0, years);
}

export function eligibleForPolicy(policy: Policy, employee: Employee) {
  const assignedCodes = Array.isArray(employee.leavePolicyCodes)
    ? employee.leavePolicyCodes
        .filter((value): value is string => typeof value === 'string')
        .map(normalizeLeavePolicyCode)
    : [];
  if (Array.isArray(employee.leavePolicyCodes)) {
    if (
      !policy.code ||
      !assignedCodes.includes(normalizeLeavePolicyCode(policy.code))
    )
      return false;
  }

  const employmentType = employee.employmentType
    ?.trim()
    .toUpperCase()
    .replace(/-/g, '_');
  const employmentStatus = employee.employmentStatus?.trim().toUpperCase();
  switch (policy.eligibility) {
    case 'PERMANENT':
      return employmentType === 'PERMANENT';
    case 'PROBATION':
      return employmentStatus === 'PROBATION';
    case 'PART_TIME':
      return employmentType === 'PART_TIME';
    case 'CONTRACT_WORKER':
      return employmentType === 'CONTRACT';
    case 'INTERN':
      return employmentType === 'INTERN';
    case 'ALL_EMPLOYEES':
    default:
      return true;
  }
}

function jsonObject(value: Prisma.JsonValue | null | undefined) {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Prisma.JsonObject)
    : null;
}

function jsonValueForCode(
  value: Prisma.JsonValue | null | undefined,
  code: string,
) {
  const object = jsonObject(value);
  if (!object) return undefined;
  const entry = Object.entries(object).find(
    ([key]) => key.trim().toUpperCase() === code,
  );
  return entry?.[1];
}

function employeePolicy(policy: Policy, employee: Employee): Policy {
  if (!policy.code) return policy;
  const code = normalizeLeavePolicyCode(policy.code);
  const employeeSettingsAllowed =
    policy.allowEmployeeSpecificSettings !== false;
  const entitlementOverride = employeeSettingsAllowed
    ? jsonValueForCode(employee.leaveEntitlementOverrides, code)
    : undefined;
  const serviceTierOverride = employeeSettingsAllowed
    ? jsonValueForCode(employee.leaveServiceEntitlementTiers, code)
    : undefined;
  const medicalOverride =
    employeeSettingsAllowed && code === 'ML'
      ? employee.medicalLeaveEntitlement
      : null;
  const medicalAnnualEntitlement =
    medicalOverride !== null && medicalOverride !== undefined
      ? medicalOverride.times(
          employee.medicalLeavePeriod?.trim().toLowerCase() === 'month'
            ? 12
            : 1,
        )
      : null;

  return {
    ...policy,
    ...(entitlementOverride !== undefined && entitlementOverride !== null
      ? { defaultEntitlement: new Prisma.Decimal(String(entitlementOverride)) }
      : {}),
    ...(medicalAnnualEntitlement !== null
      ? {
          defaultEntitlement: medicalAnnualEntitlement,
          entitlementCalculationMethod: 'FIXED',
        }
      : {}),
    ...(Array.isArray(serviceTierOverride)
      ? { serviceEntitlementTiers: serviceTierOverride }
      : {}),
  };
}

export function entitlementForService(policy: Policy, serviceYears: number) {
  const tiers = Array.isArray(policy.serviceEntitlementTiers)
    ? policy.serviceEntitlementTiers.filter(
        (value): value is Prisma.JsonObject =>
          !!value && typeof value === 'object' && !Array.isArray(value),
      )
    : [];
  for (const tier of tiers) {
    const from =
      tier.serviceFrom === null || tier.serviceFrom === undefined
        ? 0
        : Number(tier.serviceFrom);
    const to =
      tier.serviceTo === null || tier.serviceTo === undefined
        ? null
        : Number(tier.serviceTo);
    const days =
      tier.daysPerYear === null || tier.daysPerYear === undefined
        ? null
        : new Prisma.Decimal(String(tier.daysPerYear));
    if (
      days &&
      Number.isFinite(from) &&
      (to === null || Number.isFinite(to)) &&
      serviceYears >= from &&
      (to === null || serviceYears <= to)
    )
      return days;
  }
  return policy.defaultEntitlement ?? new Prisma.Decimal(0);
}

// The ledger year identifies the calendar year in which the policy cycle begins.
export function leaveCycle(
  policy: Policy,
  employee: Employee,
  date: Date,
  fiscalMonth = 1,
) {
  const startIn = (year: number) => {
    if (policy.leaveYear === 'EMPLOYMENT_ANNIVERSARY')
      return dateAtYear(employee.joinedDate, year);
    return new Date(
      Date.UTC(year, policy.leaveYear === 'FINANCIAL' ? fiscalMonth - 1 : 0, 1),
    );
  };
  let year = date.getUTCFullYear();
  if (date < startIn(year)) year--;
  const start = startIn(year);
  const end = new Date(startIn(year + 1).getTime() - dayMs);
  return { start, end };
}

export function leaveEntitlement(
  policy: Policy,
  employee: Employee,
  cycle: { start: Date; end: Date },
  asOf: Date,
) {
  const zero = new Prisma.Decimal(0);
  const manual = policy.entitlementGrantMethod === 'MANUAL';
  const empty = { earned: zero, future: manual ? null : zero };
  const ended = ['RESIGNED', 'TERMINATED', 'RETIRED'].includes(
    employee.employmentStatus?.trim().toUpperCase() ?? '',
  );
  if (
    manual ||
    policy.active === false ||
    !eligibleForPolicy(policy, employee) ||
    ((!employee.active || ended) && !employee.resignationDate)
  )
    return empty;

  const start = new Date(
    Math.max(
      +cycle.start,
      +employee.joinedDate,
      +(policy.effectiveFrom ?? cycle.start),
    ),
  );
  const end = new Date(
    Math.min(
      +cycle.end,
      +(employee.resignationDate ?? cycle.end),
      +(policy.effectiveTo ?? cycle.end),
    ),
  );
  if (end < start) return empty;

  const applicable = employeePolicy(policy, employee);
  const full =
    applicable.entitlementCalculationMethod === 'SERVICE'
      ? entitlementForService(
          applicable,
          completedServiceYears(employee.joinedDate, cycle.end),
        )
      : (applicable.defaultEntitlement ?? zero);
  function earnedThrough(date: Date) {
    if (date < start) return zero;
    const through = date < end ? date : end;
    if (applicable.entitlementGrantMethod === 'MONTHLY_ACCRUAL') {
      // A cycle starting mid-month has twelve monthly periods anchored to its start day.
      const monthIndex = (day: Date) => {
        const elapsed =
          (day.getUTCFullYear() - cycle.start.getUTCFullYear()) * 12 +
          day.getUTCMonth() -
          cycle.start.getUTCMonth();
        const lastDay = new Date(
          Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + 1, 0),
        ).getUTCDate();
        return Math.min(
          11,
          elapsed -
            Number(
              day.getUTCDate() < Math.min(cycle.start.getUTCDate(), lastDay),
            ),
        );
      };
      return full
        .times(monthIndex(through) - monthIndex(start) + 1)
        .div(12)
        .toDecimalPlaces(2);
    }
    if (applicable.entitlementGrantMethod === 'SERVICE_ANNIVERSARY') {
      let anniversary = dateAtYear(employee.joinedDate, start.getUTCFullYear());
      if (anniversary < start)
        anniversary = dateAtYear(
          employee.joinedDate,
          start.getUTCFullYear() + 1,
        );
      return anniversary <= through ? full : zero;
    }
    return full;
  }
  const earned = earnedThrough(asOf);
  return { earned, future: earnedThrough(end).minus(earned) };
}

export function accrualDays(
  policy: Policy,
  employee: Employee,
  year: number,
  fiscalMonth = 1,
) {
  const cycle = leaveCycle(
    policy,
    employee,
    new Date(Date.UTC(year, 11, 31)),
    fiscalMonth,
  );
  return leaveEntitlement(policy, employee, cycle, cycle.end).earned;
}

export async function postEarnedEntitlement(
  tx: Prisma.TransactionClient,
  companyId: string,
  employeeId: string,
  policy: Policy & { id: string },
  year: number,
  desired: Prisma.Decimal,
) {
  const existing = await tx.leaveLedger.aggregate({
    where: {
      companyId,
      employeeId,
      policyId: policy.id,
      year,
      OR: [
        { kind: 'ACCRUAL' },
        {
          kind: 'ADJUSTMENT',
          idempotencyKey: { startsWith: 'entitlement-sync:' },
        },
      ],
    },
    _sum: { days: true },
    _count: true,
  });
  const current = new Prisma.Decimal(existing._sum.days ?? 0);
  const delta = desired.minus(current);
  if (delta.isZero()) return null;

  const initial = existing._count === 0;
  const idempotencyKey = initial
    ? `accrual:${year}:${employeeId}:${policy.id}`
    : `entitlement-sync:${year}:${employeeId}:${policy.id}:${existing._count}:${desired.toFixed(2)}`;
  await tx.leaveLedger.upsert({
    where: { companyId_idempotencyKey: { companyId, idempotencyKey } },
    create: {
      companyId,
      employeeId,
      policyId: policy.id,
      year,
      days: delta,
      kind: initial ? 'ACCRUAL' : 'ADJUSTMENT',
      reason: initial
        ? `Automatic ${policy.entitlementGrantMethod.toLowerCase()} entitlement for ${year}`
        : `ENTITLEMENT_SYNC:${year}:${policy.code}`,
      idempotencyKey,
    },
    update: {},
  });
  return {
    policyId: policy.id,
    days: delta.toFixed(2),
    kind: initial ? 'ACCRUAL' : 'ADJUSTMENT',
  };
}

export async function syncEmployeeLeaveEntitlements(
  tx: Prisma.TransactionClient,
  companyId: string,
  employeeId: string,
  year: number,
) {
  const employee = await tx.employee.findUnique({
    where: { companyId_id: { companyId, id: employeeId } },
    select: {
      id: true,
      joinedDate: true,
      resignationDate: true,
      employmentType: true,
      employmentStatus: true,
      active: true,
      leavePolicyCodes: true,
      leaveEntitlementOverrides: true,
      leaveServiceEntitlementTiers: true,
      medicalLeaveEntitlement: true,
      medicalLeavePeriod: true,
    },
  });
  if (!employee) return [];

  const company = await tx.company.findUniqueOrThrow({
    where: { id: companyId },
  });
  const today = dateOnly(localDate(new Date(), company.timezone));
  const reference =
    year === today.getUTCFullYear() ? today : new Date(Date.UTC(year, 11, 31));
  const policies = await tx.leavePolicy.findMany({
    where: { companyId },
    orderBy: { code: 'asc' },
  });
  const synced: { policyId: string; days: string; kind: string }[] = [];
  for (const policy of policies) {
    const cycle = leaveCycle(
      policy,
      employee,
      reference,
      company.financialYearStartMonth,
    );
    const desired = leaveEntitlement(policy, employee, cycle, today).earned;
    const entry = await postEarnedEntitlement(
      tx,
      companyId,
      employeeId,
      policy,
      cycle.start.getUTCFullYear(),
      desired,
    );
    if (entry) synced.push(entry);
  }
  return synced;
}

export async function syncCompanyLeaveEntitlements(
  tx: Prisma.TransactionClient,
  companyId: string,
  year: number,
) {
  const employees = await tx.employee.findMany({
    where: { companyId },
    select: { id: true },
  });
  const synced: {
    employeeId: string;
    policyId: string;
    days: string;
    kind: string;
  }[] = [];
  for (const employee of employees) {
    const entries = await syncEmployeeLeaveEntitlements(
      tx,
      companyId,
      employee.id,
      year,
    );
    synced.push(
      ...entries.map((entry) => ({ employeeId: employee.id, ...entry })),
    );
  }
  return synced;
}

export function carryForwardDays(
  policy: Policy,
  previousBalance: Prisma.Decimal,
) {
  if (
    previousBalance.isNegative() ||
    policy.carryForwardPolicy === 'NONE' ||
    policy.carryForwardPolicy === 'HR_REVIEW'
  )
    return new Prisma.Decimal(0);
  if (policy.carryForwardPolicy === 'LIMITED' && policy.maximumCarryForward)
    return Prisma.Decimal.min(previousBalance, policy.maximumCarryForward);
  return previousBalance;
}
