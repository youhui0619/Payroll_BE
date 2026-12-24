import {
  ApiProperty,
  ApiPropertyOptional,
  IntersectionType,
} from '@nestjs/swagger';
import { PermissionScope } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsEnum,
  IsIn,
  IsOptional,
  IsUUID,
  ValidateNested,
} from 'class-validator';
import { defaultScope, PERMISSION_KEYS, PermissionKey } from './permissions';

/** Branches (work locations) and departments an ASSIGNED grant is limited to. None means all. */
export class CoverageDto {
  @ApiPropertyOptional({
    type: [String],
    description: 'Work locations (branches). Empty or missing means all.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  locationIds?: string[];

  @ApiPropertyOptional({
    type: [String],
    description:
      'Departments, sub-departments included. Empty or missing means all.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  departmentIds?: string[];
}

export class GrantDto {
  @ApiProperty({
    enum: PERMISSION_KEYS,
    description: 'Permission key, as `key` in GET /permissions.',
  })
  @IsIn(PERMISSION_KEYS)
  key: PermissionKey;

  @ApiPropertyOptional({
    enum: PermissionScope,
    description:
      'Optional. Defaults to OWN for self-service keys, COMPANY for company-only keys and ASSIGNED for the rest.',
  })
  @IsOptional()
  @IsEnum(PermissionScope)
  scope?: PermissionScope;
}

export class RoleAssignmentDto extends CoverageDto {
  @ApiProperty()
  @IsUUID()
  roleId: string;
}

export class MemberPermissionDto extends IntersectionType(
  GrantDto,
  CoverageDto,
) {}

/** A grant as the services use it: `key` becomes `permission`, scope filled in. */
export function toGrant<T extends GrantDto>({ key, scope, ...rest }: T) {
  return { ...rest, permission: key, scope: scope ?? defaultScope(key) };
}

export type MemberGrant = ReturnType<typeof toGrant<MemberPermissionDto>>;

export class SetMemberRolesDto {
  @ApiProperty({ type: [RoleAssignmentDto] })
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => RoleAssignmentDto)
  roles: RoleAssignmentDto[];
}

export class SetMemberPermissionsDto {
  @ApiProperty({ type: [MemberPermissionDto] })
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => MemberPermissionDto)
  permissions: MemberPermissionDto[];
}
