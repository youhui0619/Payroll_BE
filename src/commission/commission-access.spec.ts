import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Membership, Prisma } from '@prisma/client';
import { Actor, Grant } from '../auth/access';
import { AccessService } from '../auth/access.service';
import { PermissionKey } from '../auth/permissions';
import { CommissionService } from './commission.service';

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
  ({
    id: `m-${employeeId}`,
    userId: `u-${employeeId}`,
    companyId: 'company',
    employeeId,
    active: true,
  }) as Membership;

const branchA = {
  is: {
    companyId: 'company',
    OR: [{ AND: [{ locationId: { in: ['branch-a'] } }] }],
  },
};

const stored = {
  id: 'c',
  employeeId: 'emp',
  status: 'PENDING',
  amount: new Prisma.Decimal('100'),
  effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
  effectiveTo: null,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
  employee: { id: 'emp', employeeNo: 'E1', name: 'Alex' },
};

function database() {
  const db: any = {
    payrollSettings: { findUnique: jest.fn().mockResolvedValue(null) },
    employee: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'emp',
        employeeNo: 'E1',
        name: 'Alex',
        managerId: null,
        departmentId: null,
        locationId: 'branch-a',
      }),
      count: jest.fn().mockResolvedValue(1),
    },
    department: { findMany: jest.fn().mockResolvedValue([]) },
    user: { findMany: jest.fn().mockResolvedValue([]) },
    membership: { findMany: jest.fn().mockResolvedValue([]) },
    employeeCommission: {
      findUnique: jest.fn().mockResolvedValue(stored),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn(({ data }: any) => ({ ...stored, ...data })),
      update: jest.fn(({ data }: any) => ({ ...stored, ...data })),
      delete: jest.fn(),
    },
    notification: { create: jest.fn(), upsert: jest.fn() },
    auditEvent: { create: jest.fn() },
    $transaction: jest.fn(),
  };
  db.$transaction.mockImplementation((input: any) =>
    Array.isArray(input) ? Promise.all(input) : input(db),
  );
  return db;
}

const service = (db: any) =>
  new CommissionService(
    db,
    { generate: jest.fn().mockResolvedValue('COM-1') } as never,
    new AccessService(db),
  );

const input = {
  employeeId: 'emp',
  amount: '100.00',
  paymentMode: 'ONE_TIME',
  effectiveFrom: '2026-01-01',
} as never;

describe('commission by permission', () => {
  it('auto-approves a record created by a holder of commission.skip_approval', async () => {
    const db = database();
    const hr = actor('hr', [
      grant('commission.manage', 'COMPANY'),
      grant('commission.skip_approval', 'COMPANY'),
    ]);
    const result = await service(db).createRecord(member('hr'), hr, input);
    expect(result.data).toMatchObject({
      status: 'APPROVED',
      approvedBy: 'u-hr',
    });
    expect(db.membership.findMany).not.toHaveBeenCalled();
  });

  it('leaves it pending and notifies approvers otherwise', async () => {
    const db = database();
    db.membership.findMany.mockResolvedValue([
      {
        id: 'boss',
        userId: 'user-boss',
        employeeId: 'boss',
        isOwner: true,
        roleAssignments: [],
        extraPermissions: [],
      },
    ]);
    const clerk = actor('clerk', [grant('commission.manage', 'COMPANY')]);
    const result = await service(db).createRecord(
      member('clerk'),
      clerk,
      input,
    );
    expect(result.data.status).toBe('PENDING');
    expect(
      db.notification.upsert.mock.calls.map(
        ([call]: any) => call.create.userId,
      ),
    ).toEqual(['user-boss']);
  });

  it('refuses records for employees outside commission.manage', async () => {
    const db = database();
    db.employee.count.mockResolvedValue(0);
    const clerk = actor('clerk', [
      grant('commission.manage', 'ASSIGNED', ['branch-b']),
    ]);
    await expect(
      service(db).createRecord(member('clerk'), clerk, input),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service(db).cancelRecord(member('clerk'), clerk, 'c'),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service(db).record(member('clerk'), clerk, 'c'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(db.employeeCommission.create).not.toHaveBeenCalled();
  });

  it('decides only where commission.approve reaches the employee', async () => {
    const db = database();
    const viewer = actor('v', [grant('commission.view', 'COMPANY')]);
    await expect(
      service(db).decideRecord(member('v'), viewer, 'c', {
        decision: 'APPROVE',
      } as never),
    ).rejects.toBeInstanceOf(ForbiddenException);
    const approver = actor('a', [
      grant('commission.approve', 'ASSIGNED', ['branch-a']),
    ]);
    const result = await service(db).decideRecord(member('a'), approver, 'c', {
      decision: 'APPROVE',
    } as never);
    expect(result.data.status).toBe('APPROVED');
  });

  it('scopes the record list and the pending queue', async () => {
    const db = database();
    const hr = actor('hr', [
      grant('commission.view', 'ASSIGNED', ['branch-a']),
      grant('commission.approve', 'ASSIGNED', ['branch-a']),
    ]);
    const q = { page: 1, pageSize: 20 } as never;
    await service(db).listRecords(member('hr'), hr, q);
    expect(db.employeeCommission.findMany.mock.calls[0][0].where.AND).toEqual([
      { employee: branchA },
    ]);
    await service(db).listRecords(member('hr'), hr, q, true);
    expect(db.employeeCommission.findMany.mock.calls[1][0].where).toMatchObject(
      {
        AND: [{ employee: branchA, NOT: { employeeId: 'hr' } }],
        status: 'PENDING',
      },
    );
  });
});
