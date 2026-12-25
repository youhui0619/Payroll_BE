import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { PageDto } from '../common/page.dto';
import { emptyStringAsUndefined } from '../common/transformers';
import { PermissionGrantDto } from './access.dto';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

const booleanQuery = ({ value }: { value: unknown }) => {
  if (value === '') return undefined;
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return value;
};

/** `search` matches name or key. */
export class RoleQueryDto extends PageDto {
  @ApiPropertyOptional()
  @IsOptional()
  @Transform(booleanQuery)
  @IsBoolean()
  active?: boolean;
}

export class RolePermissionsDto {
  @ApiProperty({ type: [PermissionGrantDto] })
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => PermissionGrantDto)
  permissions: PermissionGrantDto[];
}

export class CreateRoleDto extends RolePermissionsDto {
  @ApiProperty({ maxLength: 100 })
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name: string;

  @ApiPropertyOptional({
    description:
      'Stable identifier (lowercase letters, digits, underscores). Generated from the name when omitted.',
  })
  @IsOptional()
  @Transform(emptyStringAsUndefined)
  @Matches(/^[a-z][a-z0-9_]{0,49}$/)
  key?: string;

  @ApiPropertyOptional({ maxLength: 500 })
  @IsOptional()
  @Transform(emptyStringAsUndefined)
  @IsString()
  @MaxLength(500)
  description?: string;

  @ApiPropertyOptional({ description: 'New employee logins get this role.' })
  @IsOptional()
  @IsBoolean()
  defaultForNewUsers?: boolean;
}

export class UpdateRoleDto {
  @ApiPropertyOptional({
    type: [PermissionGrantDto],
    description:
      "Replaces the role's whole permission list when sent; leave it out to keep the current permissions. Same as PATCH /roles/:id/permissions.",
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => PermissionGrantDto)
  permissions?: PermissionGrantDto[];

  @ApiPropertyOptional({ maxLength: 100 })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name?: string;

  @ApiPropertyOptional({ maxLength: 500, nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  defaultForNewUsers?: boolean;

  @ApiPropertyOptional({
    description: 'An inactive role grants nothing to its members.',
  })
  @IsOptional()
  @IsBoolean()
  active?: boolean;
}
