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
import { PERMISSION_KEYS, PermissionKey } from './permissions';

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
  @ApiProperty({ enum: PERMISSION_KEYS })
  @IsIn(PERMISSION_KEYS)
  permission: PermissionKey;

  @ApiProperty({ enum: PermissionScope })
  @IsEnum(PermissionScope)
  scope: PermissionScope;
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
