import { ArgumentMetadata, ValidationPipe } from '@nestjs/common';
import {
  SetMemberPermissionsDto,
  SetMemberRolesDto,
  toGrant,
} from './access.dto';
import { UpdateMemberDto } from './memberships.dto';
import { RolesService } from './roles.service';
import { CreateRoleDto } from './roles.dto';

// Same options as the API's global pipe (src/common/http-setup.ts).
const pipe = new ValidationPipe({
  transform: true,
  whitelist: true,
  forbidNonWhitelisted: true,
});
const body = (metatype: ArgumentMetadata['metatype']): ArgumentMetadata => ({
  type: 'body',
  metatype,
});

describe('grant input', () => {
  const catalogEntry = new RolesService({} as never)
    .catalog()
    .data.find((entry) => entry.key === 'leave.approve')!;

  it('accepts a GET /permissions entry as-is and keeps only key and scope', async () => {
    const dto: CreateRoleDto = await pipe.transform(
      { name: 'Branch HR', permissions: [catalogEntry] },
      body(CreateRoleDto),
    );
    expect(dto.permissions.map(toGrant)).toEqual([
      {
        permission: 'leave.approve',
        scope: 'ASSIGNED',
        locationIds: undefined,
        departmentIds: undefined,
      },
    ]);
  });

  it('needs only key', async () => {
    await expect(
      pipe.transform(
        { name: 'X', permissions: [{ key: 'leave.apply' }] },
        body(CreateRoleDto),
      ),
    ).resolves.toBeDefined();
    await expect(
      pipe.transform(
        { name: 'X', permissions: [{ scope: 'OWN' }] },
        body(CreateRoleDto),
      ),
    ).rejects.toBeDefined();
  });

  it('still rejects fields that are neither grant nor catalog fields', async () => {
    await expect(
      pipe.transform(
        { name: 'X', permissions: [{ key: 'leave.apply', extra: 1 }] },
        body(CreateRoleDto),
      ),
    ).rejects.toBeDefined();
  });

  it('accepts catalog entries for extra permissions too', async () => {
    const dto: SetMemberPermissionsDto = await pipe.transform(
      { permissions: [{ ...catalogEntry, locationIds: [] }] },
      body(SetMemberPermissionsDto),
    );
    expect(toGrant(dto.permissions[0])).toMatchObject({
      permission: 'leave.approve',
      scope: 'ASSIGNED',
    });
  });
  it('accepts a user role entry sent back unchanged', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const entry = {
      assignmentId: id,
      roleId: id,
      key: 'hr',
      name: 'HR',
      active: true,
      locationIds: [],
      departmentIds: [],
    };
    await expect(
      pipe.transform({ roles: [entry] }, body(SetMemberRolesDto)),
    ).resolves.toBeDefined();
    await expect(
      pipe.transform(
        { roles: [{ ...entry, extra: 1 }] },
        body(SetMemberRolesDto),
      ),
    ).rejects.toBeDefined();
  });

  it('accepts roles and permissions in a user update', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    await expect(
      pipe.transform(
        {
          fullName: 'Mei',
          roles: [{ roleId: id }],
          permissions: [{ key: 'claim.approve' }],
        },
        body(UpdateMemberDto),
      ),
    ).resolves.toBeDefined();
  });
});
