import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import request = require('supertest');
import { Database, DatabaseModule } from '../database.module';
import { AccessModule } from '../auth/access.service';
import { STARTER_ROLES } from '../auth/default-roles';
import { EmployeesModule } from './employees.module';

/** The access row for a member holding the starter role with this key. */
const starterAccess = (key: string) => {
  const role = STARTER_ROLES.find((r) => r.key === key)!;
  return {
    isOwner: false,
    roleAssignments: [
      {
        id: 'assignment',
        role: {
          id: key,
          key,
          name: role.name,
          active: true,
          permissions: role.permissions,
        },
        locations: [],
        departments: [],
      },
    ],
    extraPermissions: [],
  };
};

describe('employee HTTP access', () => {
  let app: INestApplication;
  let roles: string[];
  let roleKey: string;
  const db = {
    membership: { findFirst: jest.fn(), findUniqueOrThrow: jest.fn() },
    employee: { findFirst: jest.fn(), findMany: jest.fn(), count: jest.fn() },
    department: { findMany: jest.fn() },
    $transaction: jest.fn((operations: Promise<unknown>[]) =>
      Promise.all(operations),
    ),
  };
  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [DatabaseModule, AccessModule, EmployeesModule],
    })
      .overrideProvider(Database)
      .useValue(db)
      .overrideProvider(JwtService)
      .useValue({
        verifyAsync: async () => ({
          sub: 'user',
          companyId: 'company',
          membershipId: 'membership',
          version: 0,
        }),
      })
      .compile();
    app = module.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    );
    await app.init();
  });
  beforeEach(() => {
    roles = ['EMPLOYEE'];
    roleKey = 'employee';
    db.membership.findUniqueOrThrow.mockImplementation(async () =>
      starterAccess(roleKey),
    );
    db.membership.findFirst.mockImplementation(async () => ({
      id: 'membership',
      companyId: 'company',
      userId: 'user',
      employeeId: 'employee',
      roles,
    }));
    db.employee.findFirst.mockResolvedValue({
      id: 'employee',
      name: 'Employee',
    });
  });
  afterAll(async () => {
    await app.close();
  });
  it('requires login', async () => {
    await request(app.getHttpServer()).get('/api/v1/employees/me').expect(401);
  });
  it('resolves /me before the UUID route', async () => {
    const result = await request(app.getHttpServer())
      .get('/api/v1/employees/me')
      .set('Authorization', 'Bearer test')
      .expect(200);
    expect(result.body.data.id).toBe('employee');
  });
  it('limits the employee list to what employee.view reaches (own record)', async () => {
    db.employee.findMany.mockResolvedValue([]);
    db.employee.count.mockResolvedValue(0);
    await request(app.getHttpServer())
      .get('/api/v1/employees')
      .set('Authorization', 'Bearer test')
      .expect(200);
    expect(db.employee.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          AND: [
            expect.objectContaining({ companyId: 'company' }),
            { companyId: 'company', OR: [{ id: 'employee' }] },
          ],
        },
      }),
    );
  });
  it('hides another employee profile', async () => {
    db.employee.count.mockResolvedValue(0);
    await request(app.getHttpServer())
      .get('/api/v1/employees/00000000-0000-4000-8000-000000000001')
      .set('Authorization', 'Bearer test')
      .expect(404);
  });
  it('prevents employees from creating accounts', async () => {
    await request(app.getHttpServer())
      .post('/api/v1/employees/00000000-0000-4000-8000-000000000001/account')
      .set('Authorization', 'Bearer test')
      .send({ email: 'a@example.com', password: 'owner123' })
      .expect(403);
  });
  it('rejects role injection in an HR request', async () => {
    roles = ['HR'];
    roleKey = 'hr';
    await request(app.getHttpServer())
      .post('/api/v1/employees/00000000-0000-4000-8000-000000000001/account')
      .set('Authorization', 'Bearer test')
      .send({ email: 'a@example.com', password: 'owner123', roles: ['OWNER'] })
      .expect(400);
  });
});
