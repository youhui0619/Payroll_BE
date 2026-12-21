import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiTags,
} from '@nestjs/swagger';
import { EmployeePermission, TenantRequest } from '../auth/auth.decorators';
import {
  TaxFamilyDto,
  TaxFamilyResponseDto,
  TaxFamilyHistoryDto,
} from './tax-family.dto';
import { TaxFamilyService } from './tax-family.service';
import { TaxOpeningQueryDto } from './tax-openings.dto';

@ApiBearerAuth()
@ApiTags('employee-tax-inputs')
@EmployeePermission('employeeId', 'payroll.profile.view')
@Controller('employees/:employeeId/tax-family')
export class TaxFamilyController {
  constructor(private service: TaxFamilyService) {}
  @Post()
  @EmployeePermission('employeeId', 'payroll.profile.manage')
  @ApiCreatedResponse({ type: TaxFamilyResponseDto })
  save(
    @Req() r: TenantRequest,
    @Param('employeeId', ParseUUIDPipe) id: string,
    @Body() d: TaxFamilyDto,
  ) {
    return this.service.save(r.membership, id, d);
  }
  @Get()
  @ApiOkResponse({ type: TaxFamilyHistoryDto })
  history(
    @Req() r: TenantRequest,
    @Param('employeeId', ParseUUIDPipe) id: string,
    @Query() q: TaxOpeningQueryDto,
  ) {
    return this.service.history(r.membership, id, q);
  }
}
