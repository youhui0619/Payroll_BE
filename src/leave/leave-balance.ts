import { Prisma } from '@prisma/client';
import { localDate } from '../common/domain';
import { leaveCycle, leaveEntitlement } from './leave-accrual';

export const balanceEmployeeFields = {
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
} as const;

type Employee = Prisma.EmployeeGetPayload<{
  select: typeof balanceEmployeeFields;
}>;
type Policy = Parameters<typeof leaveEntitlement>[0] & {
  id: string;
  paid: boolean;
};

function byEmployeePolicy<T extends { employeeId: string; policyId: string }>(
  rows: T[],
) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = row.employeeId + ':' + row.policyId;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}

// Automatic postings from earlier versions can contain a whole year's projection.
// Compute that component from the policy, and retain actual HR credits and usage.
export async function balanceReader(
  tx: Prisma.TransactionClient,
  companyId: string,
  employeeIds: string[],
  policyIds: string[],
  reference: Date,
  asOf: Date,
  company: { timezone: string; financialYearStartMonth: number },
  excludeRequestId?: string,
) {
  const year = reference.getUTCFullYear();
  const scope = {
    companyId,
    employeeId: { in: employeeIds },
    policyId: { in: policyIds },
  };
  const [entries, reservations] = await Promise.all([
    tx.leaveLedger.findMany({
      where: {
        ...scope,
        year: { gte: year - 1, lte: year + 1 },
        OR: [
          { kind: { in: ['CARRY_FORWARD', 'USAGE', 'REVERSAL'] } },
          {
            kind: 'ADJUSTMENT',
            NOT: { idempotencyKey: { startsWith: 'entitlement-sync:' } },
          },
        ],
      },
      select: {
        employeeId: true,
        policyId: true,
        year: true,
        kind: true,
        days: true,
        createdAt: true,
        request: { select: { startDate: true } },
      },
    }),
    tx.leaveRequest.findMany({
      where: {
        ...scope,
        paid: true,
        status: 'PENDING',
        ...(excludeRequestId ? { id: { not: excludeRequestId } } : {}),
        startDate: {
          gte: new Date(Date.UTC(year - 1, 0, 1)),
          lt: new Date(Date.UTC(year + 2, 0, 1)),
        },
      },
      select: {
        employeeId: true,
        policyId: true,
        startDate: true,
        days: true,
        createdAt: true,
      },
    }),
  ]);
  const cutoff = asOf.toISOString().slice(0, 10);
  const ledger = byEmployeePolicy(
    entries.filter(
      (row) => localDate(row.createdAt, company.timezone) <= cutoff,
    ),
  );
  const pending = byEmployeePolicy(
    reservations.filter(
      (row) => localDate(row.createdAt, company.timezone) <= cutoff,
    ),
  );
  return (employee: Employee, policy: Policy) => {
    const key = employee.id + ':' + policy.id;
    const cycle = leaveCycle(
      policy,
      employee,
      reference,
      company.financialYearStartMonth,
    );
    const { earned, future } = leaveEntitlement(policy, employee, cycle, asOf);
    let entitled = earned;
    let taken = new Prisma.Decimal(0);
    let reserved = new Prisma.Decimal(0);
    for (const row of ledger.get(key) ?? []) {
      const date = row.request?.startDate;
      if (
        date
          ? date < cycle.start || date > cycle.end
          : row.year !== cycle.start.getUTCFullYear()
      )
        continue;
      if (row.kind === 'USAGE' || row.kind === 'REVERSAL')
        taken = taken.minus(row.days);
      else if (row.kind !== 'CARRY_FORWARD' || asOf >= cycle.start)
        entitled = entitled.plus(row.days);
    }
    for (const row of pending.get(key) ?? []) {
      if (row.startDate >= cycle.start && row.startDate <= cycle.end)
        reserved = reserved.plus(row.days);
    }
    const balance = entitled.minus(taken);
    return {
      entitled: entitled.toNumber(),
      taken: taken.toNumber(),
      balance: balance.toNumber(),
      futureEntitlement: future?.toNumber() ?? null,
      reserved: reserved.toNumber(),
      available: policy.paid ? balance.minus(reserved).toNumber() : null,
    };
  };
}
