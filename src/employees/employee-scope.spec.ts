import { NotFoundException } from '@nestjs/common';
import { Membership } from '@prisma/client';
import { Actor, Grant } from '../auth/access';
import { AccessService } from '../auth/access.service';
import { TenantRequest } from '../auth/auth.decorators';
import { PermissionKey } from '../auth/permissions';
import { EmployeesController } from './employees.controller';

const branchA = (permission: PermissionKey): Grant => ({
  permission,
  scope: 'ASSIGNED',
  locationIds: ['branch-a'],
  departmentIds: [],
});

/** HR for Branch A only, without salary permissions. */
const branchHr: Actor = {
  membershipId: 'hr',
  companyId: 'company',
  userId: 'hr-user',
  employeeId: null,
  isOwner: false,
  grants: [
    branchA('employee.view'),
    branchA('employee.manage'),
    branchA('employee.export'),
  ],
};
const owner: Actor = { ...branchHr, isOwner: true, grants: [] };

function setup(actor: Actor) {
  const db = {
    employee: { count: jest.fn() },
    department: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const service = {
    list: jest.fn(),
    get: jest.fn(),
    accessRecord: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    lifecycle: jest.fn(),
    salaries: jest.fn(),
  };
  const controller = new EmployeesController(
    service as never,
    {} as never,
    {} as never,
    {} as never,
    new AccessService(db as never),
  );
  const req = {
    actor,
    membership: { companyId: 'company', userId: actor.userId } as Membership,
  } as TenantRequest;
  return { db, service, controller, req };
}

const inBranch = (branch: string) => ({
  managerId: null,
  departmentId: null,
  locationId: branch,
});

describe('employee access by branch', () => {
  it('lists only employees in the assigned branch', async () => {
    const { service, controller, req } = setup(branchHr);
    await controller.list(req, { page: 1, pageSize: 20 } as never);
    expect(service.list).toHaveBeenCalledWith('company', expect.anything(), {
      companyId: 'company',
      OR: [{ AND: [{ locationId: { in: ['branch-a'] } }] }],
    });
  });

  it('hides an employee from another branch', async () => {
    const { db, service, controller, req } = setup(branchHr);
    db.employee.count.mockResolvedValue(0);
    await expect(controller.get(req, 'other')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(service.get).not.toHaveBeenCalled();
  });

  it('shows a branch employee without pay to someone lacking salary.view', async () => {
    const { db, service, controller, req } = setup(branchHr);
    db.employee.count.mockResolvedValue(1);
    await controller.get(req, 'employee');
    expect(service.get).toHaveBeenCalledWith('company', 'employee', {
      includePay: false,
    });
  });

  it('shows pay to an owner', async () => {
    const { service, controller, req } = setup(owner);
    await controller.get(req, 'employee');
    expect(service.get).toHaveBeenCalledWith('company', 'employee', {
      includePay: true,
    });
  });

  it('creates only inside the assigned branch', async () => {
    const { service, controller, req } = setup(branchHr);
    await expect(
      controller.create(req, { locationId: 'branch-b' } as never),
    ).rejects.toMatchObject({ response: { code: 'OUTSIDE_SCOPE' } });
    await controller.create(req, { locationId: 'branch-a' } as never);
    expect(service.create).toHaveBeenCalledTimes(1);
  });

  it('refuses moving an employee out of the assigned branch', async () => {
    const { db, service, controller, req } = setup(branchHr);
    db.employee.count.mockResolvedValue(1);
    service.accessRecord.mockResolvedValue({
      id: 'employee',
      ...inBranch('branch-a'),
    });
    await expect(
      controller.update(req, 'employee', { locationId: 'branch-b' } as never),
    ).rejects.toMatchObject({ response: { code: 'OUTSIDE_SCOPE' } });
    await controller.update(req, 'employee', { name: 'New name' } as never);
    expect(service.update).toHaveBeenCalledTimes(1);
  });

  it('needs employee.salary.manage to change basic salary', async () => {
    const { db, service, controller, req } = setup(branchHr);
    db.employee.count.mockResolvedValue(1);
    service.accessRecord.mockResolvedValue({
      id: 'employee',
      ...inBranch('branch-a'),
    });
    await expect(
      controller.update(req, 'employee', { basicSalary: 5000 } as never),
    ).rejects.toMatchObject({ response: { code: 'SALARY_NOT_ALLOWED' } });
    await expect(
      controller.create(req, {
        locationId: 'branch-a',
        basicSalary: 5000,
      } as never),
    ).rejects.toMatchObject({ response: { code: 'SALARY_NOT_ALLOWED' } });
    expect(service.update).not.toHaveBeenCalled();
  });

  it('refuses lifecycle changes and salary history outside the scope', async () => {
    const { db, service, controller, req } = setup(branchHr);
    db.employee.count.mockResolvedValue(0);
    await expect(
      controller.resign(req, 'other', { reason: 'x' } as never),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      controller.salaries(req, 'other', {} as never),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(service.lifecycle).not.toHaveBeenCalled();
    expect(service.salaries).not.toHaveBeenCalled();
  });
});
