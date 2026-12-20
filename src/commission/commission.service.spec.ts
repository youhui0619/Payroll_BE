import { Prisma } from '@prisma/client';
import { CommissionService } from './commission.service';

const membership = {
  id: 'membership',
  userId: 'user',
  companyId: 'company',
  employeeId: null,
  roles: ['FINANCE'],
  active: true,
} as any;

const actor = (isOwner: boolean, grants: any[] = []) => ({
  membershipId: 'membership',
  companyId: 'company',
  userId: 'user',
  employeeId: null,
  isOwner,
  grants,
});
const owner = actor(true);
/** May record commissions company-wide but not approve them. */
const finance = actor(false, [
  {
    permission: 'commission.manage',
    scope: 'COMPANY',
    locationIds: [],
    departmentIds: [],
  },
]);

function database() {
  const db: any = {
    payrollSettings: { findUnique: jest.fn() },
    employee: { findFirst: jest.fn() },
    user: { findMany: jest.fn().mockResolvedValue([]) },
    membership: { findMany: jest.fn().mockResolvedValue([]) },
    employeeCommission: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
    auditEvent: { create: jest.fn() },
    $transaction: jest.fn(),
  };
  db.$transaction.mockImplementation((input: unknown) => {
    if (Array.isArray(input)) return Promise.all(input);
    return (input as (tx: any) => unknown)(db);
  });
  return db;
}

describe('CommissionService', () => {
  it('creates a direct employee commission and generates its code from settings', async () => {
    const db = database();
    const numbering = { generate: jest.fn().mockResolvedValue('COM-2026-01-EMP-001-0001') };
    db.payrollSettings.findUnique.mockResolvedValue({
      commissionAndIncentivesNumberFormat: 'COM-{YYYY}-{MM}-{EMPLOYEE_ID}-{NUMBERING}',
    });
    db.employee.findFirst.mockResolvedValue({
      id: 'employee',
      employeeNo: 'EMP-001',
      name: 'Alex',
    });
    db.employeeCommission.create.mockImplementation(({ data }: any) => ({
      ...data,
      id: 'record',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      employee: { id: 'employee', employeeNo: 'EMP-001', name: 'Alex' },
    }));

    const result = await new CommissionService(db, numbering as any).createRecord(membership, finance, {
      employeeId: 'employee',
      amount: '1200.00',
      paymentMode: 'ONE_TIME',
      effectiveFrom: '2026-01-01',
      description: 'January incentive',
      referenceId: 'INV-001',
      notes: 'Approved by finance',
    });

    expect(numbering.generate).toHaveBeenCalledWith(expect.objectContaining({
      counterType: 'COMMISSION_INCENTIVES',
      format: 'COM-{YYYY}-{MM}-{EMPLOYEE_ID}-{NUMBERING}',
    }));
    expect(db.employeeCommission.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          code: 'COM-2026-01-EMP-001-0001',
          amount: expect.any(Prisma.Decimal),
          status: 'PENDING',
        }),
      }),
    );
    expect(result.data).toEqual(expect.objectContaining({
      code: 'COM-2026-01-EMP-001-0001',
      employeeName: 'Alex',
      amount: 1200,
      description: 'January incentive',
    }));
  });

  it('cancels a pending commission record', async () => {
    const db = database();
    db.employeeCommission.findUnique.mockResolvedValue({
      id: 'record',
      employeeId: 'employee',
      status: 'PENDING',
    });
    db.employeeCommission.update.mockResolvedValue({
      id: 'record',
      status: 'CANCELLED',
      amount: new Prisma.Decimal('250'),
      effectiveFrom: new Date('2026-01-01'),
      effectiveTo: null,
      createdAt: new Date('2026-01-01'),
      updatedAt: new Date('2026-01-01'),
    });

    const result = await new CommissionService(db, {} as any).cancelRecord(membership, owner, 'record');

    expect(db.employeeCommission.update).toHaveBeenCalledWith(expect.objectContaining({
      data: { status: 'CANCELLED' },
    }));
    expect(result.data.status).toBe('CANCELLED');
  });

  it('refuses to cancel a commission that a payroll run has included', async () => {
    const db = database();
    db.employeeCommission.findUnique.mockResolvedValue({
      id: 'record',
      status: 'APPROVED',
      payrollRunId: 'run',
    });

    await expect(
      new CommissionService(db, {} as any).cancelRecord(membership, owner, 'record'),
    ).rejects.toMatchObject({ status: 409 });
    expect(db.employeeCommission.update).not.toHaveBeenCalled();
  });

  it('returns the approver details after a decision', async () => {
    const db = database();
    db.employeeCommission.findUnique.mockResolvedValue({
      id: 'record',
      status: 'PENDING',
    });
    db.employeeCommission.update.mockImplementation(({ data }: any) => ({
      id: 'record',
      amount: new Prisma.Decimal('100'),
      effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
      createdBy: 'creator',
      ...data,
      employee: { id: 'employee', employeeNo: 'EMP-001', name: 'Alex' },
    }));
    db.user.findMany.mockResolvedValue([
      { id: 'user', fullName: 'Fiona Finance', email: 'fiona@example.com' },
      { id: 'creator', fullName: null, email: 'hr@example.com' },
    ]);

    const result = await new CommissionService(db, {} as any).decideRecord(
      membership,
      owner,
      'record',
      { decision: 'APPROVE' } as any,
    );

    expect(result.data).toEqual(
      expect.objectContaining({
        status: 'APPROVED',
        approvedBy: 'user',
        approver: { id: 'user', name: 'Fiona Finance', email: 'fiona@example.com' },
        creator: { id: 'creator', name: null, email: 'hr@example.com' },
      }),
    );
  });
});
