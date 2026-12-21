import { NotFoundException } from '@nestjs/common';
import { Membership } from '@prisma/client';
import { Actor, Grant } from '../auth/access';
import { AccessService } from '../auth/access.service';
import { PermissionKey } from '../auth/permissions';
import { ClaimsService } from './claims.service';

const grant = (
  permission: PermissionKey,
  scope: Grant['scope'],
  locationIds: string[] = [],
): Grant => ({ permission, scope, locationIds, departmentIds: [] });

const actor = (
  employeeId: string | null,
  grants: Grant[],
  isOwner = false,
): Actor => ({
  membershipId: `m-${employeeId}`,
  companyId: 'company',
  userId: `u-${employeeId}`,
  employeeId,
  isOwner,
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

/** Staff in Branch A: the claimant reports to a manager. */
const claimant = {
  id: 'emp',
  managerId: 'mgr',
  departmentId: null,
  locationId: 'branch-a',
  joinedDate: new Date('2020-01-01'),
};

/** Membership rows as AccessService.holders reads them. */
const accessRow = (
  id: string,
  employeeId: string | null,
  grants: Grant[],
  isOwner = false,
) => ({
  id,
  userId: `user-${id}`,
  employeeId,
  isOwner,
  roleAssignments: [
    {
      id: `ra-${id}`,
      role: {
        id: `role-${id}`,
        key: `role-${id}`,
        name: id,
        active: true,
        permissions: grants.map(({ permission, scope }) => ({
          permission,
          scope,
        })),
      },
      locations: (grants[0]?.locationIds ?? []).map((locationId) => ({
        locationId,
      })),
      departments: [],
    },
  ],
  extraPermissions: [],
});

function database() {
  const db: any = {
    employee: {
      findFirst: jest.fn().mockResolvedValue(claimant),
      count: jest.fn().mockResolvedValue(1),
    },
    claimType: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'type',
        code: 'T',
        name: 'Travel',
        active: true,
        receiptRequired: false,
        maxAmount: null,
        effectiveFrom: null,
        effectiveTo: null,
      }),
    },
    claim: {
      create: jest.fn().mockResolvedValue({ id: 'claim' }),
      update: jest.fn(({ data }: any) => ({ id: 'claim', ...data })),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
    },
    claimEvent: { create: jest.fn() },
    auditEvent: { create: jest.fn() },
    department: { findMany: jest.fn().mockResolvedValue([]) },
    membership: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    notification: { create: jest.fn(), upsert: jest.fn() },
    $transaction: jest.fn(),
  };
  db.$transaction.mockImplementation((input: any) =>
    Array.isArray(input) ? Promise.all(input) : input(db),
  );
  return db;
}

const service = (db: any) => new ClaimsService(db, new AccessService(db));
const input = {
  typeId: 'type',
  date: '2026-03-01',
  amount: '50.00',
  description: 'Taxi',
  paymentMethod: 'BANK_TRANSFER',
} as never;

describe('claims by permission', () => {
  it('auto-approves a claim entered by a holder of claim.skip_approval', async () => {
    const db = database();
    const hr = actor('hr', [
      grant('claim.apply_on_behalf', 'COMPANY'),
      grant('claim.skip_approval', 'COMPANY'),
    ]);
    const result = await service(db).create(member('hr'), hr, {
      ...(input as object),
      employeeId: 'emp',
    } as never);
    expect(result.data.status).toBe('APPROVED');
    expect(db.membership.findMany).not.toHaveBeenCalled();
  });

  it('leaves a claim pending when the submitter may approve but not skip approval', async () => {
    const db = database();
    const approver = actor('mgr', [
      grant('claim.apply_on_behalf', 'COMPANY'),
      grant('claim.approve', 'COMPANY'),
    ]);
    const result = await service(db).create(member('mgr'), approver, {
      ...(input as object),
      employeeId: 'emp',
    } as never);
    expect(result.data.status).toBe('PENDING');
  });

  it('never skips approval of your own claim', async () => {
    const db = database();
    const self = actor('emp', [
      grant('claim.apply', 'OWN'),
      grant('claim.skip_approval', 'COMPANY'),
    ]);
    const result = await service(db).create(member('emp'), self, input);
    expect(result.data.status).toBe('PENDING');
  });

  it('leaves an on-behalf claim pending when the submitter cannot approve it', async () => {
    const db = database();
    const clerk = actor('clerk', [grant('claim.apply_on_behalf', 'COMPANY')]);
    const result = await service(db).create(member('clerk'), clerk, {
      ...(input as object),
      employeeId: 'emp',
    } as never);
    expect(result.data.status).toBe('PENDING');
  });

  it('refuses entering a claim for someone outside claim.apply_on_behalf', async () => {
    const db = database();
    db.employee.count.mockResolvedValue(0);
    const clerk = actor('clerk', [
      grant('claim.apply_on_behalf', 'ASSIGNED', ['branch-b']),
    ]);
    await expect(
      service(db).create(member('clerk'), clerk, {
        ...(input as object),
        employeeId: 'emp',
      } as never),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(db.claim.create).not.toHaveBeenCalled();
  });

  it('keeps your own claim pending even if you hold claim.approve', async () => {
    const db = database();
    const self = actor('emp', [
      grant('claim.apply', 'OWN'),
      grant('claim.approve', 'COMPANY'),
    ]);
    const result = await service(db).create(member('emp'), self, input);
    expect(result.data.status).toBe('PENDING');
  });

  it('notifies everyone whose claim.approve reaches the claimant', async () => {
    const db = database();
    db.membership.findMany.mockResolvedValue([
      accessRow('owner', null, [], true),
      accessRow('hr-a', 'hr-a', [
        grant('claim.approve', 'ASSIGNED', ['branch-a']),
      ]),
      accessRow('hr-b', 'hr-b', [
        grant('claim.approve', 'ASSIGNED', ['branch-b']),
      ]),
      accessRow('mgr', 'mgr', [grant('claim.approve', 'DIRECT_REPORTS')]),
      accessRow('other-mgr', 'x', [grant('claim.approve', 'DIRECT_REPORTS')]),
      accessRow('viewer', 'v', [grant('claim.view', 'COMPANY')]),
    ]);
    const self = actor('emp', [grant('claim.apply', 'OWN')]);
    await service(db).create(member('emp'), self, input);
    const recipients = db.notification.upsert.mock.calls.map(
      ([call]: any) => call.create.userId,
    );
    expect(recipients.sort()).toEqual(['user-hr-a', 'user-mgr', 'user-owner']);
  });

  it('queues only pending claims the approver reaches, never their own', async () => {
    const db = database();
    const approver = actor('hr', [
      grant('claim.approve', 'ASSIGNED', ['branch-a']),
    ]);
    await service(db).list(
      member('hr'),
      approver,
      { page: 1, pageSize: 20 } as never,
      'pending',
    );
    const where = db.claim.findMany.mock.calls[0][0].where;
    expect(where.AND[0]).toEqual({
      companyId: 'company',
      status: 'PENDING',
      employee: {
        is: {
          companyId: 'company',
          OR: [{ AND: [{ locationId: { in: ['branch-a'] } }] }],
        },
      },
      NOT: { employeeId: 'hr' },
    });
  });
});
