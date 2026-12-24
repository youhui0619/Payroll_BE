import { ArgumentMetadata, ValidationPipe } from '@nestjs/common';
import { SetMemberPermissionsDto, toGrant } from './access.dto';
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
});
