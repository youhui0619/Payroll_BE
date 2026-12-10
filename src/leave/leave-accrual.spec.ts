import { Prisma } from '@prisma/client';
import {
  accrualDays,
  leaveCycle,
  leaveEntitlement,
  carryForwardDays,
  completedServiceYears,
  entitlementForService,
  eligibleForPolicy,
  syncEmployeeLeaveEntitlements,
} from './leave-accrual';

const employee = {
  joinedDate: new Date('2023-06-15T00:00:00.000Z'),
  resignationDate: null,
  employmentType: 'PERMANENT',
  employmentStatus: 'ACTIVE',
  active: true,
};

const policy = {
  defaultEntitlement: new Prisma.Decimal(12),
  serviceEntitlementTiers: null,
  entitlementCalculationMethod: 'FIXED',
  entitlementGrantMethod: 'ANNUAL',
  eligibility: 'ALL_EMPLOYEES',
  carryForwardPolicy: 'LIMITED',
  maximumCarryForward: new Prisma.Decimal(5),
};

describe('leave accrual rules', () => {
  it('calculates completed service and the full annual grant for a partial year', () => {
    expect(
      completedServiceYears(
        new Date('2023-06-15T00:00:00.000Z'),
        new Date('2026-06-14T00:00:00.000Z'),
      ),
    ).toBe(2);
    expect(
      accrualDays(
        policy,
        { ...employee, joinedDate: new Date('2026-07-01T00:00:00.000Z') },
        2026,
      ).toFixed(2),
    ).toBe('12.00');
  });

  it('earns only the current eligible months and splits the rounded yearly total', () => {
    const monthly = {
      ...policy,
      code: 'CUSTOM',
      defaultEntitlement: new Prisma.Decimal(8),
      entitlementGrantMethod: 'MONTHLY_ACCRUAL',
    };
    const worker = { ...employee, joinedDate: new Date('2026-09-20') };
    const asOf = new Date('2026-09-20');
    const cycle = leaveCycle(monthly, worker, asOf);
    for (const [date, earned, future] of [
      ['2026-09-19', '0.00', '2.67'],
      ['2026-09-20', '0.67', '2.00'],
      ['2026-10-01', '1.33', '1.34'],
      ['2026-12-31', '2.67', '0.00'],
    ]) {
      const result = leaveEntitlement(monthly, worker, cycle, new Date(date));
      expect([result.earned.toFixed(2), result.future?.toFixed(2)]).toEqual([
        earned,
        future,
      ]);
    }
    const leaving = leaveEntitlement(
      monthly,
      { ...worker, resignationDate: new Date('2026-11-05') },
      cycle,
      asOf,
    );
    expect(leaving.future?.toFixed(2)).toBe('1.33');
  });

  it('uses the configured fiscal and employment-anniversary cycles and manual grant semantics', () => {
    const asOf = new Date('2026-09-14');
    const fiscal = {
      ...policy,
      leaveYear: 'FINANCIAL',
      entitlementGrantMethod: 'MONTHLY_ACCRUAL',
    };
    const cycle = leaveCycle(fiscal, employee, asOf, 7);
    expect(
      leaveEntitlement(fiscal, employee, cycle, asOf).earned.toNumber(),
    ).toBe(3);
    const anniversary = {
      ...policy,
      leaveYear: 'EMPLOYMENT_ANNIVERSARY',
      entitlementGrantMethod: 'MONTHLY_ACCRUAL',
    };
    const ownYear = leaveCycle(anniversary, employee, asOf);
    expect(ownYear.start.toISOString().slice(0, 10)).toBe('2026-06-15');
    expect(
      leaveEntitlement(anniversary, employee, ownYear, asOf).future?.toNumber(),
    ).toBe(9);
    expect(
      leaveEntitlement(
        { ...policy, entitlementGrantMethod: 'MANUAL' },
        employee,
        cycle,
        asOf,
      ).future,
    ).toBeNull();
    const anniversaryGrant = {
      ...policy,
      entitlementGrantMethod: 'SERVICE_ANNIVERSARY',
    };
    const before = leaveEntitlement(
      anniversaryGrant,
      employee,
      leaveCycle(policy, employee, asOf),
      new Date('2026-06-14'),
    );
    expect(before.earned.toNumber()).toBe(0);
    expect(before.future?.toNumber()).toBe(12);
  });

  it('supports service tiers, eligibility and monthly accrual', () => {
    const tiered = {
      ...policy,
      entitlementCalculationMethod: 'SERVICE',
      serviceEntitlementTiers: [
        { serviceFrom: 0, serviceTo: 1, daysPerYear: 8 },
        { serviceFrom: 2, serviceTo: null, daysPerYear: 14 },
      ],
    };
    expect(entitlementForService(tiered, 2).toFixed(2)).toBe('14.00');
    expect(
      eligibleForPolicy({ ...policy, eligibility: 'PERMANENT' }, employee),
    ).toBe(true);
    expect(
      eligibleForPolicy(
        { ...policy, eligibility: 'PART_TIME' },
        { ...employee, employmentType: 'PART-TIME' },
      ),
    ).toBe(true);
    expect(
      accrualDays(
        { ...policy, entitlementGrantMethod: 'MONTHLY_ACCRUAL' },
        { ...employee, joinedDate: new Date('2026-07-15T00:00:00.000Z') },
        2026,
      ).toFixed(2),
    ).toBe('6.00');
  });

  it('applies employee policy assignments and entitlement overrides', () => {
    const assigned = {
      ...employee,
      leavePolicyCodes: ['AL'],
      leaveEntitlementOverrides: { AL: 10 },
    };
    expect(
      accrualDays({ ...policy, code: 'AL' }, assigned, 2026).toFixed(2),
    ).toBe('10.00');
    expect(
      accrualDays({ ...policy, code: 'ML' }, assigned, 2026).toFixed(2),
    ).toBe('0.00');
    expect(
      accrualDays(
        { ...policy, code: 'AL' },
        { ...employee, employmentStatus: 'RESIGNED', active: true },
        2026,
      ).toFixed(2),
    ).toBe('0.00');
    expect(
      accrualDays(
        { ...policy, code: 'ML' },
        {
          ...employee,
          medicalLeaveEntitlement: new Prisma.Decimal(2),
          medicalLeavePeriod: 'month',
        },
        2026,
      ).toFixed(2),
    ).toBe('24.00');
  });

  it('treats an empty policy assignment as no leave selection', () => {
    expect(
      accrualDays(
        { ...policy, code: 'AL' },
        { ...employee, leavePolicyCodes: [] },
        2026,
      ).toFixed(2),
    ).toBe('0.00');
  });

  it('creates an idempotent accrual and adjusts it when entitlement changes', async () => {
    const tx: any = {
      company: {
        findUniqueOrThrow: jest
          .fn()
          .mockResolvedValue({
            timezone: 'Asia/Kuala_Lumpur',
            financialYearStartMonth: 1,
          }),
      },
      employee: { findUnique: jest.fn() },
      leavePolicy: { findMany: jest.fn() },
      leaveLedger: { aggregate: jest.fn(), upsert: jest.fn() },
    };
    const employeeWithId = { ...employee, id: 'employee' };
    const annualLeave = {
      ...policy,
      id: 'policy',
      code: 'AL',
      defaultEntitlement: new Prisma.Decimal(8),
    };
    tx.employee.findUnique.mockResolvedValue(employeeWithId);
    tx.leavePolicy.findMany.mockResolvedValue([annualLeave]);
    tx.leaveLedger.aggregate.mockResolvedValue({
      _count: 0,
      _sum: { days: null },
    });

    await syncEmployeeLeaveEntitlements(tx, 'company', 'employee', 2024);

    expect(tx.leaveLedger.upsert).toHaveBeenCalledWith({
      where: {
        companyId_idempotencyKey: {
          companyId: 'company',
          idempotencyKey: 'accrual:2024:employee:policy',
        },
      },
      create: expect.objectContaining({
        days: new Prisma.Decimal(8),
        kind: 'ACCRUAL',
      }),
      update: {},
    });

    tx.leaveLedger.aggregate.mockResolvedValue({
      _count: 1,
      _sum: { days: new Prisma.Decimal(8) },
    });
    tx.leavePolicy.findMany.mockResolvedValue([
      { ...annualLeave, defaultEntitlement: new Prisma.Decimal(12) },
    ]);
    await syncEmployeeLeaveEntitlements(tx, 'company', 'employee', 2024);

    expect(tx.leaveLedger.upsert).toHaveBeenLastCalledWith({
      where: {
        companyId_idempotencyKey: {
          companyId: 'company',
          idempotencyKey: 'entitlement-sync:2024:employee:policy:1:12.00',
        },
      },
      create: expect.objectContaining({
        days: new Prisma.Decimal(4),
        kind: 'ADJUSTMENT',
        reason: 'ENTITLEMENT_SYNC:2024:AL',
      }),
      update: {},
    });
  });

  it('caps carry-forward and skips HR-review carry', () => {
    expect(carryForwardDays(policy, new Prisma.Decimal(8)).toFixed(2)).toBe(
      '5.00',
    );
    expect(
      carryForwardDays(
        { ...policy, carryForwardPolicy: 'HR_REVIEW' },
        new Prisma.Decimal(8),
      ).toFixed(2),
    ).toBe('0.00');
  });
});
