import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { PageDto } from '../common/page.dto';
import { emptyStringAsUndefined } from '../common/transformers';
import { MemberPermissionDto, RoleAssignmentDto } from './access.dto';

const booleanQuery = ({ value }: { value: unknown }) => {
  if (value === '') return undefined;
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return value;
};

export class UserQueryDto extends PageDto {
  @ApiPropertyOptional({ description: 'Only members holding this role.' })
  @IsOptional()
  @Transform(emptyStringAsUndefined)
  @IsUUID()
  roleId?: string;

  @ApiPropertyOptional({ description: 'Only owners, or only non-owners.' })
  @IsOptional()
  @Transform(booleanQuery)
  @IsBoolean()
  isOwner?: boolean;

  @ApiPropertyOptional({ description: 'Filter by active or inactive access.' })
  @IsOptional()
  @Transform(booleanQuery)
  @IsBoolean()
  active?: boolean;
}

export class CreateMemberDto {
  @ApiPropertyOptional()
  @IsOptional()
  @Transform(emptyStringAsUndefined)
  @IsString()
  @MaxLength(200)
  fullName?: string;
  @ApiProperty()
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  @IsEmail()
  @MaxLength(254)
  email: string;
  @ApiProperty({ minLength: 8 })
  @IsString()
  @MinLength(8)
  @MaxLength(128)
  password: string;
  @ApiPropertyOptional()
  @IsOptional()
  @Transform(emptyStringAsUndefined)
  @IsUUID()
  employeeId?: string;
  @ApiPropertyOptional({
    type: [RoleAssignmentDto],
    description:
      "Roles to assign. When omitted, the company's default roles are assigned.",
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => RoleAssignmentDto)
  roles?: RoleAssignmentDto[];
  @ApiPropertyOptional({
    type: [MemberPermissionDto],
    description: 'Extra permissions on top of the roles.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => MemberPermissionDto)
  permissions?: MemberPermissionDto[];
}

export class UpdateMemberDto {
  @ApiPropertyOptional()
  @IsOptional()
  @Transform(emptyStringAsUndefined)
  @IsString()
  @MaxLength(200)
  fullName?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  active?: boolean;

  @ApiPropertyOptional({
    type: [RoleAssignmentDto],
    description:
      "Replaces the user's roles when sent; leave it out to keep them. Same as PATCH /users/:userId/roles.",
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => RoleAssignmentDto)
  roles?: RoleAssignmentDto[];

  @ApiPropertyOptional({
    type: [MemberPermissionDto],
    description:
      "Replaces the user's extra permissions when sent; leave it out to keep them. Same as PATCH /users/:userId/permissions.",
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => MemberPermissionDto)
  permissions?: MemberPermissionDto[];
}

export class SetOwnerDto {
  @ApiProperty() @IsBoolean() isOwner: boolean;
}
