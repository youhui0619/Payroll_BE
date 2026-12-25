import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import * as request from 'supertest';
import { JwtService } from '@nestjs/jwt';
import { AppModule } from '../src/app.module';
import { Database } from '../src/database.module';
import { configureHttp } from '../src/common/http-setup';
import { openApi } from '../src/common/openapi';

const ROLE_ID = '11111111-1111-4111-8111-111111111111';
const rolePath = `/api/v1/roles/${ROLE_ID}`;

type Saved = { permission: string; scope: string }[];

/** PATCH /roles/:id/permissions through the real HTTP stack and validation. */
describe('role permissions over HTTP', () => {
  let app: INestApplication;
  let token: string;
  let saved: Saved;
  let owner = true;

  const roleRow = () => ({
    id: ROLE_ID,
    key: 'branch_hr',
    name: 'Branch HR',
    description: null,
    defaultForNewUsers: false,
    active: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    permissions: saved,
    _count: { assignments: 0 },
  });

  const db: any = {
    membership: {
      findFirst: jest.fn(async () => ({
        id: 'membership',
        companyId: 'company',
        userId: 'user',
        employeeId: null,
        active: true,
        user: { active: true, tokenVersion: 0 },
        company: { active: true },
      })),
      findUniqueOrThrow: jest.fn(async () => ({
        isOwner: owner,
        roleAssignments: [],
        extraPermissions: [],
      })),
    },
    role: {
      findFirst: jest.fn(async () => roleRow()),
      update: jest.fn(async () => roleRow()),
    },
    rolePermission: {
      deleteMany: jest.fn(async () => {
        saved = [];
      }),
      createMany: jest.fn(async ({ data }: { data: Saved }) => {
        saved = data.map(({ permission, scope }) => ({ permission, scope }));
      }),
    },
    auditEvent: { create: jest.fn() },
  };
  db.$transaction = jest.fn((fn: unknown) =>
    typeof fn === 'function' ? fn(db) : Promise.all(fn as unknown[]),
  );

  const previousSecret = process.env.JWT_SECRET;
  beforeAll(async () => {
    process.env.JWT_SECRET = 'test-only-secret-with-more-than-32-characters';
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(Database)
      .useValue(db)
      .compile();
    app = moduleFixture.createNestApplication();
    configureHttp(app);
    await app.init();
    token = await app.get(JwtService).signAsync({
      sub: 'user',
      companyId: 'company',
      membershipId: 'membership',
      version: 0,
    });
  });

  afterAll(async () => {
    await app?.close();
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  });

  beforeEach(() => {
    owner = true;
    saved = [{ permission: 'payroll.run.pay', scope: 'COMPANY' }];
  });

  const patchPermissions = (body: unknown) =>
    request(app.getHttpServer())
      .patch(rolePath + '/permissions')
      .set('Authorization', 'Bearer ' + token)
      .send(body as object);

  it('replaces the list with keys, filling in default scopes', async () => {
    const response = await patchPermissions({
      permissions: [
        { key: 'leave.approve' },
        { key: 'claim.approve', scope: 'COMPANY' },
        { key: 'leave.apply' },
        { key: 'payroll.view' },
      ],
    }).expect(200);
    expect(saved).toEqual([
      { permission: 'leave.approve', scope: 'ASSIGNED' },
      { permission: 'claim.approve', scope: 'COMPANY' },
      { permission: 'leave.apply', scope: 'OWN' },
      { permission: 'payroll.view', scope: 'COMPANY' },
    ]);
    // Each entry has the GET /permissions fields plus the role's scope.
    expect(response.body.data.permissions).toContainEqual({
      key: 'leave.approve',
      module: 'leave',
      label: 'Approve leave',
      kind: 'employee',
      scopes: [
        'OWN',
        'DIRECT_REPORTS',
        'HEADED_DEPARTMENTS',
        'ASSIGNED',
        'COMPANY',
      ],
      scope: 'ASSIGNED',
    });
  });

  it('accepts entries from GET /permissions unchanged', async () => {
    const catalog = await request(app.getHttpServer())
      .get('/api/v1/permissions')
      .set('Authorization', 'Bearer ' + token)
      .expect(200);
    const entries = catalog.body.data.filter((entry: { key: string }) =>
      ['leave.approve', 'claim.approve'].includes(entry.key),
    );
    await patchPermissions({ permissions: entries }).expect(200);
    expect(saved).toEqual(
      expect.arrayContaining([
        { permission: 'leave.approve', scope: 'ASSIGNED' },
        { permission: 'claim.approve', scope: 'ASSIGNED' },
      ]),
    );
  });

  it('accepts a role response sent back unchanged', async () => {
    const role = await request(app.getHttpServer())
      .get(rolePath)
      .set('Authorization', 'Bearer ' + token)
      .expect(200);
    await patchPermissions({ permissions: role.body.data.permissions }).expect(
      200,
    );
    expect(saved).toEqual([
      { permission: 'payroll.run.pay', scope: 'COMPANY' },
    ]);
  });

  it('clears every permission with an empty list', async () => {
    await patchPermissions({ permissions: [] }).expect(200);
    expect(saved).toEqual([]);
  });

  it('rejects malformed input without changing anything', async () => {
    for (const body of [
      {},
      { permissions: 'leave.approve' },
      { permissions: ['leave.approve'] },
      { permissions: [{ scope: 'COMPANY' }] },
      { permissions: [{ key: 'not.a.permission' }] },
      { permissions: [{ key: 'leave.approve', scope: 'EVERYONE' }] },
      { permissions: [{ key: 'leave.approve', extra: true }] },
    ]) {
      await patchPermissions(body).expect(400);
    }
    const invalidScope = await patchPermissions({
      permissions: [{ key: 'payroll.view', scope: 'OWN' }],
    }).expect(422);
    expect(invalidScope.body.code).toBe('INVALID_SCOPE');
    const duplicate = await patchPermissions({
      permissions: [{ key: 'leave.approve' }, { key: 'leave.approve' }],
    }).expect(422);
    expect(duplicate.body.code).toBe('DUPLICATE_PERMISSION');
    expect(saved).toEqual([
      { permission: 'payroll.run.pay', scope: 'COMPANY' },
    ]);
  });

  it('updates name and permissions together on PATCH /roles/:id', async () => {
    const role = await request(app.getHttpServer())
      .get(rolePath)
      .set('Authorization', 'Bearer ' + token)
      .expect(200);
    const response = await request(app.getHttpServer())
      .patch(rolePath)
      .set('Authorization', 'Bearer ' + token)
      .send({
        name: 'Branch HR',
        description: 'HR for selected branches',
        // A role's own entries, sent back unchanged, plus a new key.
        permissions: [...role.body.data.permissions, { key: 'leave.approve' }],
      })
      .expect(200);
    expect(saved).toEqual([
      { permission: 'payroll.run.pay', scope: 'COMPANY' },
      { permission: 'leave.approve', scope: 'ASSIGNED' },
    ]);
    expect(response.body.data.permissions).toHaveLength(2);
  });

  it('keeps permissions when PATCH /roles/:id leaves them out', async () => {
    await request(app.getHttpServer())
      .patch(rolePath)
      .set('Authorization', 'Bearer ' + token)
      .send({ name: 'Renamed' })
      .expect(200);
    expect(saved).toEqual([
      { permission: 'payroll.run.pay', scope: 'COMPANY' },
    ]);
  });

  it('refuses a member without role.manage', async () => {
    owner = false;
    await patchPermissions({ permissions: [{ key: 'leave.approve' }] }).expect(
      403,
    );
    expect(saved).toEqual([
      { permission: 'payroll.run.pay', scope: 'COMPANY' },
    ]);
  });

  it('documents the request body with the permission grant schema', () => {
    const doc: any = openApi(app);
    const body =
      doc.paths['/api/v1/roles/{id}/permissions'].patch.requestBody.content[
        'application/json'
      ].schema;
    expect(body.$ref).toBe('#/components/schemas/RolePermissionsDto');
    const items =
      doc.components.schemas.RolePermissionsDto.properties.permissions.items;
    expect(items.$ref).toBe('#/components/schemas/PermissionGrantDto');
    expect(doc.components.schemas.PermissionGrantDto.required).toEqual(['key']);
  });
});
