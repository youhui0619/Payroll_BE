import {
  ApiHideProperty,
  ApiProperty,
  ApiPropertyOptional,
  IntersectionType,
} from '@nestjs/swagger';
import { PermissionScope } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  Allow,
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

export class PermissionGrantDto {
  @ApiProperty({
    enum: PERMISSION_KEYS,
    description:
      'Permission key, as `key` in GET /permissions. A GET /permissions entry may be sent as-is: its module, label, kind and scopes are ignored.',
  })
  @IsIn(PERMISSION_KEYS)
  key: PermissionKey;

  // Catalog-only fields, accepted so a GET /permissions entry can be sent
  // unchanged. They are never read or stored.
  @ApiHideProperty() @Allow() module?: unknown;
  @ApiHideProperty() @Allow() label?: unknown;
  @ApiHideProperty() @Allow() kind?: unknown;
  @ApiHideProperty() @Allow() scopes?: unknown;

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

  // Fields of a `roles` entry from GET /users/:userId. Accepted so an entry
  // can be sent back unchanged, then ignored: only roleId and the
  // branches/departments are saved.
  @ApiHideProperty() @Allow() assignmentId?: unknown;
  @ApiHideProperty() @Allow() key?: unknown;
  @ApiHideProperty() @Allow() name?: unknown;
  @ApiHideProperty() @Allow() active?: unknown;
}

export class MemberPermissionDto extends IntersectionType(
  PermissionGrantDto,
  CoverageDto,
) {}

/**
 * A grant as the services use it: `key` becomes `permission`, scope filled
 * in. Only known fields are kept, so catalog fields are dropped.
 */
export function toGrant(grant: PermissionGrantDto & CoverageDto) {
  return {
    permission: grant.key,
    scope: grant.scope ?? defaultScope(grant.key),
    locationIds: grant.locationIds,
    departmentIds: grant.departmentIds,
  };
}

export type MemberGrant = ReturnType<typeof toGrant>;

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
