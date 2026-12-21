import { AuthGuard } from './auth.guard';
import {
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { PermissionScope } from '@prisma/client';
import { AccessService } from './access.service';
import { PermissionRequirement } from './auth.decorators';
import { PermissionKey } from './permissions';

describe('tenant authentication guard', () => {
  const request: Record<string, unknown> = {
    headers: { authorization: 'Bearer test' },
  };
  const ctx = {
    getHandler: () => null,
    getClass: () => null,
    switchToHttp: () => ({ getRequest: () => request }),
  };
  const token = {
    sub: 'user',
    membershipId: 'membership',
    companyId: 'company',
    version: 2,
  };
  const membership = {
    id: 'membership',
    companyId: 'company',
    userId: 'user',
    employeeId: 'me',
  };
  const db = {
    membership: { findFirst: jest.fn(), findUniqueOrThrow: jest.fn() },
    employee: { count: jest.fn() },
    department: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const jwt = { verifyAsync: jest.fn().mockResolvedValue(token) };
  let required: PermissionRequirement | undefined;
  const reflector = {
    getAllAndOverride: jest.fn((key) =>
      key === 'permission' ? required : false,
    ),
  };
  const guard = new AuthGuard(
    db as never,
    jwt as never,
    reflector as never,
    new AccessService(db as never),
  );

  /** The member holds these grants through one role. */
  function holds(
    grants: { permission: PermissionKey; scope: PermissionScope }[],
    isOwner = false,
  ) {
    db.membership.findFirst.mockResolvedValue(membership);
    db.membership.findUniqueOrThrow.mockResolvedValue({
      isOwner,
      roleAssignments: [
        {
          id: 'assignment',
          role: {
            id: 'role',
            key: 'role',
            name: 'Role',
            active: true,
            permissions: grants,
          },
          locations: [],
          departments: [],
        },
      ],
      extraPermissions: [],
    });
  }

  beforeEach(() => {
    required = undefined;
    db.employee.count.mockReset();
  });

  it('requires the token membership, tenant and active identity together', async () => {
    holds([]);
    expect(await guard.canActivate(ctx as never)).toBe(true);
    expect(db.membership.findFirst).toHaveBeenCalledWith({
      where: {
        id: 'membership',
        userId: 'user',
        companyId: 'company',
        active: true,
        company: { active: true },
        user: { active: true, tokenVersion: 2 },
      },
    });
    expect(request.actor).toMatchObject({ membershipId: 'membership' });
  });

  it('rejects a missing, disabled or stale membership', async () => {
    db.membership.findFirst.mockResolvedValue(null);
    await expect(guard.canActivate(ctx as never)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('lets an owner through any permission check', async () => {
    holds([], true);
    required = { any: ['role.manage'], reach: 'company' };
    expect(await guard.canActivate(ctx as never)).toBe(true);
  });

  it('company reach needs the permission for the whole company', async () => {
    required = { any: ['employee.view'], reach: 'company' };
    holds([{ permission: 'employee.view', scope: 'OWN' }]);
    await expect(guard.canActivate(ctx as never)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    holds([{ permission: 'employee.view', scope: 'COMPANY' }]);
    expect(await guard.canActivate(ctx as never)).toBe(true);
  });

  it('company reach accepts an all-branch ASSIGNED grant', async () => {
    required = { any: ['employee.view'], reach: 'company' };
    holds([{ permission: 'employee.view', scope: 'ASSIGNED' }]);
    expect(await guard.canActivate(ctx as never)).toBe(true);
  });

  it('scoped reach accepts any scope, and any of the listed permissions', async () => {
    required = { any: ['claim.apply', 'claim.approve'], reach: 'scoped' };
    holds([{ permission: 'claim.approve', scope: 'DIRECT_REPORTS' }]);
    expect(await guard.canActivate(ctx as never)).toBe(true);
    holds([{ permission: 'leave.approve', scope: 'COMPANY' }]);
    await expect(guard.canActivate(ctx as never)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('own reach needs the permission to cover the caller', async () => {
    required = { any: ['leave.view'], reach: 'own' };
    holds([{ permission: 'leave.view', scope: 'OWN' }]);
    expect(await guard.canActivate(ctx as never)).toBe(true);
    holds([{ permission: 'leave.view', scope: 'DIRECT_REPORTS' }]);
    db.employee.count.mockResolvedValue(0);
    await expect(guard.canActivate(ctx as never)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('employee reach needs the permission to cover the employee in the route', async () => {
    const employeeId = '11111111-1111-4111-8111-111111111111';
    required = {
      any: ['payroll.profile.view'],
      reach: 'employee',
      param: 'employeeId',
    };
    request.params = { employeeId };
    holds([{ permission: 'payroll.profile.view', scope: 'DIRECT_REPORTS' }]);
    db.employee.count.mockResolvedValue(1);
    expect(await guard.canActivate(ctx as never)).toBe(true);
    expect(db.employee.count.mock.calls[0][0].where.AND[0]).toEqual({
      companyId: 'company',
      id: employeeId,
    });
    db.employee.count.mockResolvedValue(0);
    await expect(guard.canActivate(ctx as never)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    holds([]);
    await expect(guard.canActivate(ctx as never)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    delete request.params;
  });

  it('employee reach leaves a malformed ID to the route pipe', async () => {
    required = {
      any: ['payroll.profile.view'],
      reach: 'employee',
      param: 'id',
    };
    request.params = { id: 'not-a-uuid' };
    holds([{ permission: 'payroll.profile.view', scope: 'DIRECT_REPORTS' }]);
    expect(await guard.canActivate(ctx as never)).toBe(true);
    expect(db.employee.count).not.toHaveBeenCalled();
    delete request.params;
  });

  it('own reach is refused when no employee is linked', async () => {
    required = { any: ['leave.view'], reach: 'own' };
    holds([{ permission: 'leave.view', scope: 'COMPANY' }]);
    db.membership.findFirst.mockResolvedValue({
      ...membership,
      employeeId: null,
    });
    await expect(guard.canActivate(ctx as never)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('ignores grants from an inactive role', async () => {
    required = { any: ['employee.view'], reach: 'company' };
    holds([{ permission: 'employee.view', scope: 'COMPANY' }]);
    const row = await db.membership.findUniqueOrThrow();
    row.roleAssignments[0].role.active = false;
    db.membership.findUniqueOrThrow.mockResolvedValue(row);
    await expect(guard.canActivate(ctx as never)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });
});
