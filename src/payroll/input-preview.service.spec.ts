import {
  DEFAULT_CLAIM_COMPONENT_CODE,
  InputPreviewService,
} from './input-preview.service';

const membership = { companyId: 'company', userId: 'user' } as any;
const stop = new Error('stop after source collection');

function transaction(settings: Record<string, unknown> | null) {
  const tx: any = {
    payrollRun: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'run',
        companyId: 'company',
        year: 2026,
        month: 3,
        status: 'DRAFT',
        settingsSnapshot: settings,
      }),
    },
    employee: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'employee',
        active: true,
        includeOvertime: true,
        joinedDate: new Date('2025-06-01T00:00:00.000Z'),
        salaries: [],
      }),
    },
    payrollComponentDefinition: { findMany: jest.fn().mockResolvedValue([]) },
    payrollInput: { findMany: jest.fn().mockResolvedValue([]) },
    leaveRequest: { findMany: jest.fn().mockResolvedValue([]) },
    payrollSettings: { findUnique: jest.fn().mockResolvedValue(null) },
    claim: {
      findMany: jest.fn().mockResolvedValue([
        { id: 'claim', payrollRunId: null, payrollComponentCode: null },
      ]),
    },
    employeeCommission: { findMany: jest.fn().mockResolvedValue([]) },
    // Source collection is what is under test; stop before assembly.
    overtimeRequest: { findMany: jest.fn().mockRejectedValue(stop) },
  };
  return tx;
}

describe('InputPreviewService source collection', () => {
  it('collects approved payroll claims, commissions and overtime up to the month end, carrying over untaken ones', async () => {
    const tx = transaction(null);
    await expect(
      new InputPreviewService({} as any).resolve(tx, membership, 'run', 'employee'),
    ).rejects.toBe(stop);

    expect(tx.claim.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          companyId: 'company',
          employeeId: 'employee',
          status: 'APPROVED',
          paymentMethod: 'PAYROLL',
          date: { lt: new Date('2026-04-01T00:00:00.000Z') },
          OR: [{ payrollRunId: null }, { payrollRunId: 'run' }],
        },
      }),
    );
    expect(tx.overtimeRequest.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          companyId: 'company',
          employeeId: 'employee',
          status: 'APPROVED',
          overtimeDate: {
            gte: new Date('2025-06-01T00:00:00.000Z'),
            lt: new Date('2026-04-01T00:00:00.000Z'),
          },
          OR: [{ payrollRunId: null }, { payrollRunId: 'run' }],
        },
      }),
    );
    expect(tx.employeeCommission.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: 'APPROVED',
          OR: expect.arrayContaining([
            {
              paymentMode: 'ONE_TIME',
              effectiveFrom: { lt: new Date('2026-04-01T00:00:00.000Z') },
              OR: [{ payrollRunId: null }, { payrollRunId: 'run' }],
            },
          ]),
        }),
      }),
    );
    expect(DEFAULT_CLAIM_COMPONENT_CODE).toBe('CLAIM');
  });

  it('skips sources whose payroll inclusion switch is off', async () => {
    const tx = transaction({
      includeClaimsAndAllowance: false,
      includeCommissionAndIncentives: false,
      includeOvertime: false,
      standardWorkingHoursPerDay: null,
      normalWorkingDayMultiplier: null,
      restDayOvertimeMultiplier: null,
      publicHolidayOvertimeMultiplier: null,
    });
    // With every source switched off, resolution continues past collection;
    // stop at the next query instead.
    tx.employeePayrollProfileVersion = {
      findMany: jest.fn().mockRejectedValue(stop),
    };
    await new InputPreviewService({} as any)
      .resolve(tx, membership, 'run', 'employee')
      .catch(() => undefined);

    expect(tx.claim.findMany).not.toHaveBeenCalled();
    expect(tx.employeeCommission.findMany).not.toHaveBeenCalled();
    expect(tx.overtimeRequest.findMany).not.toHaveBeenCalled();
  });
});
