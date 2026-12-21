import { NotFoundException } from '@nestjs/common';
import { Membership } from '@prisma/client';
import { Actor, Grant } from '../auth/access';
import { AccessService } from '../auth/access.service';
import { PermissionKey } from '../auth/permissions';
import { LeaveService } from '../leave/leave.service';
import { WorkforceService } from '../workforce/workforce.service';
import { ReportsService } from './reports.service';

const grant = (
  permission: PermissionKey,
  scope: Grant['scope'],
  locationIds: string[] = [],
): Grant => ({ permission, scope, locationIds, departmentIds: [] });

const actor = (grants: Grant[]): Actor => ({
  membershipId: 'm',
  companyId: 'company',
  userId: 'u',
  employeeId: 'me',
  isOwner: false,
  grants,
});

const member = { id: 'm', userId: 'u', companyId: 'company' } as Membership;

/** report.view (and friends) limited to Branch A. */
const branchA = {
  companyId: 'company',
  OR: [{ AND: [{ locationId: { in: ['branch-a'] } }] }],
};

describe('reports by report.view scope', () => {
  function database() {
    const db: any = {
      company: {
        findUniqueOrThrow: jest
          .fn()
          .mockResolvedValue({ timezone: 'Asia/Kuala_Lumpur' }),
      },
      payrollRun: {
        groupBy: jest.fn().mockResolvedValue([]),
        findMany: jest.fn().mockResolvedValue([]),
      },
      employee: { findMany: jest.fn().mockResolvedValue([]) },
      leaveRequest: {
        count: jest.fn().mockResolvedValue(0),
        findMany: jest.fn().mockResolvedValue([]),
      },
      claim: {
        count: jest.fn().mockResolvedValue(0),
        findMany: jest.fn().mockResolvedValue([]),
      },
      overtimeRequest: { count: jest.fn().mockResolvedValue(0) },
      attendanceAdjustment: { count: jest.fn().mockResolvedValue(0) },
      attendanceSession: {
        count: jest.fn().mockResolvedValue(0),
        findMany: jest.fn().mockResolvedValue([]),
      },
      publicHoliday: { findMany: jest.fn().mockResolvedValue([]) },
      department: { findMany: jest.fn().mockResolvedValue([]) },
      auditEvent: { create: jest.fn() },
      $transaction: jest.fn((ops: any[]) => Promise.all(ops)),
    };
    return db;
  }
  const hr = actor([grant('report.view', 'ASSIGNED', ['branch-a'])]);

  it('counts only reached employees on the dashboard', async () => {
    const db = database();
    await new ReportsService(db, new AccessService(db)).dashboard(member, hr);
    expect(db.employee.findMany.mock.calls[0][0].where).toEqual({
      AND: [branchA],
      companyId: 'company',
      active: true,
    });
    for (const model of [
      'leaveRequest',
      'claim',
      'overtimeRequest',
      'attendanceAdjustment',
    ])
      expect(db[model].count.mock.calls[0][0].where.employee).toEqual({
        is: branchA,
      });
  });

  it('exports only reached employees', async () => {
    const db = database();
    await new ReportsService(db, new AccessService(db)).claims(member, hr, {
      from: '2026-01-01',
      to: '2026-01-31',
    });
    expect(db.claim.findMany.mock.calls[0][0].where.employee).toEqual({
      is: branchA,
    });
  });
});

describe('leave entitlements by scope', () => {
  it('refuses a balance adjustment outside leave.entitlement.manage', async () => {
    const db: any = {
      employee: {
        count: jest.fn().mockResolvedValue(0),
        findUnique: jest.fn(),
      },
      leavePolicy: { findUnique: jest.fn().mockResolvedValue({ id: 'p' }) },
      department: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn((fn: any) => fn(db)),
    };
    const service = new LeaveService(db, {} as never, new AccessService(db));
    await expect(
      service.grant(
        member,
        actor([grant('leave.entitlement.manage', 'ASSIGNED', ['branch-a'])]),
        {
          employeeId: 'emp',
          policyId: 'p',
          year: 2026,
          days: '1.00',
          reason: 'Correction',
          idempotencyKey: 'key',
        },
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(db.employee.findUnique).not.toHaveBeenCalled();
  });
});

describe('workforce assignment by scope', () => {
  it('refuses moving an employee out of the branches you manage', async () => {
    const db: any = {
      employee: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'emp',
          managerId: null,
          departmentId: null,
          locationId: 'branch-a',
        }),
        update: jest.fn(),
      },
      workLocation: { findFirst: jest.fn().mockResolvedValue({ id: 'b' }) },
      department: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn((fn: any) => fn(db)),
    };
    const service = new WorkforceService(db, new AccessService(db));
    const hr = actor([grant('employee.manage', 'ASSIGNED', ['branch-a'])]);
    await expect(
      service.assign(member, hr, 'emp', { locationId: 'branch-b' }),
    ).rejects.toMatchObject({ response: { code: 'OUTSIDE_SCOPE' } });
    expect(db.employee.update).not.toHaveBeenCalled();
  });
});
