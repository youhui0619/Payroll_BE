import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsDateString,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
} from 'class-validator';
import { PageDto } from '../common/page.dto';
import { emptyStringAsUndefined } from '../common/transformers';

export const PAYMENT_MODES = ['ONE_TIME', 'RECURRING'] as const;
export const RECORD_STATUSES = [
  'PENDING',
  'APPROVED',
  'REJECTED',
  'CANCELLED',
  'PAID',
] as const;

const decimal = /^(0|[1-9]\d{0,11})(\.\d{1,2})?$/;

const asString = ({ value }: { value: unknown }) =>
  value === null || value === undefined || value === '' ? null : String(value);

export class CommissionRecordDto {
  @ApiProperty()
  @IsUUID()
  employeeId: string;

  @ApiProperty({ example: '1000.00' })
  @Transform(asString)
  @IsString()
  @Matches(decimal)
  amount: string;

  @ApiPropertyOptional({ enum: PAYMENT_MODES, default: 'ONE_TIME' })
  @IsOptional()
  @Transform(emptyStringAsUndefined)
  @IsIn(PAYMENT_MODES)
  paymentMode?: (typeof PAYMENT_MODES)[number];

  @ApiProperty({ format: 'date', example: '2026-11-15' })
  @IsDateString({ strict: true })
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  effectiveFrom: string;

  @ApiPropertyOptional({ nullable: true, format: 'date' })
  @IsOptional()
  @Transform(emptyStringAsUndefined)
  @IsDateString({ strict: true })
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  effectiveTo?: string | null;

  @ApiPropertyOptional({ nullable: true, maxLength: 100 })
  @IsOptional()
  @Transform(asString)
  @IsString()
  @Length(1, 100)
  referenceId?: string | null;

  @ApiPropertyOptional({ nullable: true, maxLength: 250 })
  @IsOptional()
  @Transform(asString)
  @IsString()
  @Length(1, 250)
  description?: string | null;

  @ApiPropertyOptional({ nullable: true, maxLength: 2000 })
  @IsOptional()
  @Transform(asString)
  @IsString()
  @Length(1, 2000)
  notes?: string | null;
}

export class UpdateCommissionRecordDto extends PartialType(CommissionRecordDto) {}

export class CommissionRecordQueryDto extends PageDto {
  @ApiPropertyOptional({ enum: RECORD_STATUSES })
  @IsOptional()
  @Transform(emptyStringAsUndefined)
  @IsIn(RECORD_STATUSES)
  status?: (typeof RECORD_STATUSES)[number];

  @ApiPropertyOptional()
  @IsOptional()
  @Transform(emptyStringAsUndefined)
  @IsUUID()
  employeeId?: string;

  @ApiPropertyOptional({ enum: PAYMENT_MODES })
  @IsOptional()
  @Transform(emptyStringAsUndefined)
  @IsIn(PAYMENT_MODES)
  paymentMode?: (typeof PAYMENT_MODES)[number];

  @ApiPropertyOptional({ format: 'date' })
  @IsOptional()
  @Transform(emptyStringAsUndefined)
  @IsDateString({ strict: true })
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  from?: string;

  @ApiPropertyOptional({ format: 'date' })
  @IsOptional()
  @Transform(emptyStringAsUndefined)
  @IsDateString({ strict: true })
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  to?: string;
}
