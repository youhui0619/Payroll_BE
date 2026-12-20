import { HttpException } from '@nestjs/common';
import {
  forbidSelfEmployeeChange,
  forbidSelfPayChange,
} from '../common/domain';
import { CommissionService } from '../commission/commission.service';
import {
  employedUntil,
  isPayrollEligible,
  lastEmploymentDate,
  payrollEmployeeWhere,
} from './payroll-eligibility';
import { PayrollExecutionService } from './payroll-execution.service';
import { calculateSalary } from './salary-calculator';

const d = (value: string) => new Date(value + 'T00:00:00.000Z');
const member = (roles: string[], employeeId: string | null = 'self') =>
  ({
    id: 'membership',
    userId: 'user',
    companyId: 'company',
    employeeId,
    roles,
    isOwner: roles.includes('OWNER'),
    active: true,
  }) as any;
const actor = (permissions: string[]) => ({
  employeeId: 'self',
  isOwner: false,
  grants: permissions.map((permission) => ({
    permission: permission as never,
    scope: 'OWN' as const,
    locationIds: [],
    departmentIds: [],
  })),
});
const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return ((error as HttpException).getResponse() as { code?: string }).code;
  }
  return undefined;
};

describe('payroll eligibility for leavers', () => {
  const leaver = {
    active: false,
    joinedDate: d('2025-01-01'),
    employmentStatus: 'RESIGNED',
    resignationDate: d('2026-01-15'),
  };

  it('keeps a resigned employee on the payroll for their last month only', () => {
    expect(isPayrollEligible(leaver, 2026, 1)).toBe(true);
    expect(isPayrollEligible(leaver, 2026, 2)).toBe(false);
  });

  it('still excludes inactive employees who did not leave', () => {
    expect(
      isPayrollEligible(
        { ...leaver, employmentStatus: 'ACTIVE', resignationDate: null },
        2026,
        1,
      ),
    ).toBe(false);
  });

  it('excludes employees who join after the month', () => {
    expect(
      isPayrollEligible(
        {
          active: true,
          joinedDate: d('2026-02-01'),
          employmentStatus: 'ACTIVE',
          resignationDate: null,
        },
        2026,
        1,
      ),
    ).toBe(false);
  });

  it('builds a query that admits leavers whose last day is in the month', () => {
    expect(payrollEmployeeWhere('company', 2026, 1)).toEqual({
      companyId: 'company',
      joinedDate: { lt: d('2026-02-01') },
      AND: [
        {
          OR: [
            { resignationDate: null },
            { resignationDate: { gte: d('2026-01-01') } },
          ],
        },
        {
          OR: [
            { active: true },
            {
              employmentStatus: { in: ['RESIGNED', 'TERMINATED', 'RETIRED'] },
              resignationDate: { not: null },
            },
          ],
        },
      ],
    });
  });

  it('prorates the final salary to the last day of employment', () => {
    expect(
      calculateSalary({
        year: 2026,
        month: 1,
        joinedDate: '2025-01-01',
        lastEmploymentDate: lastEmploymentDate(leaver),
        salaries: [
          { id: 'salary', amount: '3100.00', effectiveFrom: '2025-01-01' },
        ],
      }).payableSalary,
    ).toBe('1500.00');
  });

  it('ignores unpaid leave after the last day of employment', () => {
    expect(employedUntil(leaver, d('2026-02-01'))).toEqual(d('2026-01-16'));
    expect(employedUntil({ resignationDate: null }, d('2026-02-01'))).toEqual(
      d('2026-02-01'),
    );
  });
});

describe('self-pay safeguards', () => {
  it('blocks HR and Finance from changing their own pay', () => {
    expect(code(() => forbidSelfPayChange(member(['HR']), 'self'))).toBe(
      'SELF_PAY_CHANGE_FORBIDDEN',
    );
    expect(code(() => forbidSelfPayChange(member(['FINANCE']), 'self'))).toBe(
      'SELF_PAY_CHANGE_FORBIDDEN',
    );
    expect(code(() => forbidSelfPayChange(member(['HR']), 'other'))).toBe(
      undefined,
    );
    expect(
      code(() => forbidSelfPayChange(member(['OWNER', 'EMPLOYEE']), 'self')),
    ).toBe(undefined);
  });

  it('allows your own pay changes only with payroll.self_pay.manage', () => {
    const hr = member(['HR']);
    expect(
      code(() => forbidSelfPayChange(hr, 'self', actor(['employee.manage']))),
    ).toBe('SELF_PAY_CHANGE_FORBIDDEN');
    expect(
      code(() =>
        forbidSelfPayChange(hr, 'self', actor(['payroll.self_pay.manage'])),
      ),
    ).toBe(undefined);
    expect(
      code(() =>
        forbidSelfEmployeeChange(
          hr,
          'self',
          { bankAccount: '1' },
          actor(['payroll.self_pay.manage']),
        ),
      ),
    ).toBe(undefined);
  });

  it('lets HR edit personal details but not pay fields on their own record', () => {
    const hr = member(['HR', 'EMPLOYEE']);
    expect(
      code(() =>
        forbidSelfEmployeeChange(hr, 'self', {
          contactNo: '0123',
          city: 'Ipoh',
          basicSalary: undefined,
        }),
      ),
    ).toBe(undefined);
    for (const field of ['basicSalary', 'bankAccount', 'managerId', 'active'])
      expect(
        code(() => forbidSelfEmployeeChange(hr, 'self', { [field]: 1 })),
      ).toBe('SELF_PAY_CHANGE_FORBIDDEN');
    expect(
      code(() => forbidSelfEmployeeChange(hr, 'other', { bankAccount: '1' })),
    ).toBe(undefined);
  });
});

describe('payroll maker-checker', () => {
  function service(calculatedBy: string | null) {
    const db: any = {
      payrollRun: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'run',
          companyId: 'company',
          year: 2026,
          month: 1,
          status: 'CALCULATED',
          calculatedBy,
        }),
        update: jest.fn(({ data }: any) => ({
          id: 'run',
          companyId: 'company',
          year: 2026,
          month: 1,
          ...data,
        })),
      },
      payrollEmployee: { count: jest.fn().mockResolvedValue(3) },
      auditEvent: { create: jest.fn() },
      $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn(db)),
    };
    return { db, svc: new PayrollExecutionService(db, {} as any) };
  }

  it('rejects HR approving a run they calculated', async () => {
    const { db, svc } = service('user');
    await expect(svc.approve(member(['HR']), 'run')).rejects.toMatchObject({
      response: { code: 'PAYROLL_SELF_APPROVAL' },
    });
    expect(db.payrollRun.update).not.toHaveBeenCalled();
  });

  it('allows a different administrator, or the owner, to approve', async () => {
    const other = service('someone-else');
    await expect(
      other.svc.approve(member(['FINANCE']), 'run'),
    ).resolves.toMatchObject({ data: { status: 'APPROVED' } });
    const owner = service('user');
    await expect(
      owner.svc.approve(member(['OWNER']), 'run'),
    ).resolves.toMatchObject({ data: { status: 'APPROVED' } });
  });
});

describe('commission self-approval', () => {
  it('rejects approving a commission for yourself', async () => {
    const db: any = {
      employeeCommission: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'c',
          employeeId: 'self',
          status: 'PENDING',
        }),
        update: jest.fn(),
      },
      $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn(db)),
    };
    await expect(
      new CommissionService(db, {} as any).decideRecord(
        member(['OWNER']),
        {
          membershipId: 'membership',
          companyId: 'company',
          userId: 'user',
          employeeId: 'self',
          isOwner: true,
          grants: [],
        },
        'c',
        { decision: 'APPROVE' } as any,
      ),
    ).rejects.toThrow('You cannot approve your own commission.');
    expect(db.employeeCommission.update).not.toHaveBeenCalled();
  });
});
