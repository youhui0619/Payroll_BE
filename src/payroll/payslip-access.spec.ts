import { NotFoundException } from '@nestjs/common';
import { Membership } from '@prisma/client';
import { Actor, Grant } from '../auth/access';
import { AccessService } from '../auth/access.service';
import { PermissionKey } from '../auth/permissions';
import { FilesService } from '../files/files.service';
import { PayrollExecutionService } from './payroll-execution.service';

const grant = (
  permission: PermissionKey,
  scope: Grant['scope'],
  locationIds: string[] = [],
): Grant => ({ permission, scope, locationIds, departmentIds: [] });

const actor = (employeeId: string | null, grants: Grant[]): Actor => ({
  membershipId: `m-${employeeId}`,
  companyId: 'company',
  userId: `u-${employeeId}`,
  employeeId,
  isOwner: false,
  grants,
});

const member = (employeeId: string | null) =>
  ({ id: 'm', userId: 'u', companyId: 'company', employeeId }) as Membership;

const branchA = {
  companyId: 'company',
  OR: [{ AND: [{ locationId: { in: ['branch-a'] } }] }],
};

describe('payslips by permission', () => {
  function setup(rows: any[]) {
    const db: any = {
      payrollRun: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 'run', status: 'PUBLISHED' }),
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 'run', status: 'PUBLISHED' }),
      },
      payrollEmployee: {
        findMany: jest.fn().mockResolvedValue(rows),
        count: jest.fn().mockResolvedValue(rows.length),
        findUnique: jest.fn(),
      },
      employee: { count: jest.fn().mockResolvedValue(0) },
      department: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn(),
    };
    db.$transaction.mockImplementation((fn: any) => fn(db));
    const service = new PayrollExecutionService(
      db,
      {} as never,
      { generate: jest.fn() } as never,
      new AccessService(db),
    );
    jest
      .spyOn(service as any, 'run')
      .mockResolvedValue({ id: 'run', status: 'PUBLISHED' });
    jest
      .spyOn(service as any, 'payslipData')
      .mockImplementation((row: any) => ({ employeeId: row.employeeId }));
    return { db, service };
  }
  const row = (
    employeeId: string,
    locationId: string,
    visibility?: string,
  ) => ({
    employeeId,
    snapshot: { payslipSettings: { employeeVisibility: visibility } },
    employee: {
      id: employeeId,
      managerId: null,
      departmentId: null,
      locationId,
    },
  });

  it('lists payslips the caller reaches and filters by payslip.view', async () => {
    const { db, service } = setup([row('a1', 'branch-a', 'ADMINS_ONLY')]);
    const hr = actor('hr', [grant('payslip.view', 'ASSIGNED', ['branch-a'])]);
    const result = await service.payslips(member('hr'), hr, 'run', {
      page: 1,
      pageSize: 20,
    });
    expect(db.payrollEmployee.findMany.mock.calls[0][0].where).toEqual({
      companyId: 'company',
      runId: 'run',
      employee: { is: branchA },
    });
    // Staff see payslips hidden from employees.
    expect(result.data).toEqual([{ employeeId: 'a1' }]);
  });

  it('hides your own payslip when it is ADMINS_ONLY', async () => {
    const { service } = setup([row('emp', 'branch-a', 'ADMINS_ONLY')]);
    const self = actor('emp', [grant('payslip.view', 'OWN')]);
    const result = await service.payslips(member('emp'), self, 'run', {
      page: 1,
      pageSize: 20,
    });
    expect(result.data).toEqual([]);
    expect(result.meta.total).toBe(0);
  });

  it('refuses another employee payslip outside payslip.view', async () => {
    const { service } = setup([]);
    const hr = actor('hr', [grant('payslip.view', 'ASSIGNED', ['branch-b'])]);
    await expect(
      service.payslip(member('hr'), hr, 'run', 'a1'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('files by permission', () => {
  it('builds the readable-file filter from the caller permissions', async () => {
    const db: any = {
      storedFile: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
      department: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn((ops: any[]) => Promise.all(ops)),
    };
    const service = new FilesService(
      db,
      {} as never,
      {} as never,
      new AccessService(db),
    );
    const approver = actor('mgr', [
      grant('leave.approve', 'ASSIGNED', ['branch-a']),
    ]);
    await service.list(member('mgr'), approver, { page: 1, pageSize: 20 });
    expect(db.storedFile.findMany.mock.calls[0][0].where.AND).toEqual([
      {
        OR: [
          { employeeId: 'mgr' },
          { category: 'LEAVE_DOCUMENT', employee: { is: branchA } },
        ],
      },
    ]);
  });

  it('lets leave approvers read leave documents but not employee documents', async () => {
    const file = (category: string) => ({
      id: 'f',
      employeeId: 'emp',
      category,
      archived: false,
    });
    const db: any = {
      storedFile: { findUnique: jest.fn() },
      employee: { count: jest.fn().mockResolvedValue(1) },
      department: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const service = new FilesService(
      db,
      {} as never,
      {} as never,
      new AccessService(db),
    );
    const approver = actor('mgr', [grant('leave.approve', 'DIRECT_REPORTS')]);
    db.storedFile.findUnique.mockResolvedValue(file('LEAVE_DOCUMENT'));
    await expect(
      service.authorized(member('mgr'), approver, 'f'),
    ).resolves.toMatchObject({ id: 'f' });
    db.storedFile.findUnique.mockResolvedValue(file('EMPLOYEE_DOCUMENT'));
    await expect(
      service.authorized(member('mgr'), approver, 'f'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
