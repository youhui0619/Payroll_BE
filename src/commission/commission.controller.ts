import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Roles, TenantRequest } from '../auth/auth.decorators';
import { DecisionDto } from '../common/domain';
import {
  CommissionRecordDto,
  CommissionRecordQueryDto,
  UpdateCommissionRecordDto,
} from './commission.dto';
import { CommissionService } from './commission.service';

@ApiBearerAuth()
@ApiTags('commission')
@Controller('commission')
export class CommissionController {
  constructor(private service: CommissionService) {}

  @Get('records/pending')
  @Roles('OWNER', 'HR', 'FINANCE')
  pendingRecords(
    @Req() r: TenantRequest,
    @Query() q: CommissionRecordQueryDto,
  ) {
    return this.service.listRecords(r.membership, q, true);
  }

  @Get('records')
  @Roles('OWNER', 'HR', 'FINANCE')
  records(@Req() r: TenantRequest, @Query() q: CommissionRecordQueryDto) {
    return this.service.listRecords(r.membership, q);
  }

  @Post('records')
  @Roles('OWNER', 'HR', 'FINANCE')
  createRecord(@Req() r: TenantRequest, @Body() d: CommissionRecordDto) {
    return this.service.createRecord(r.membership, d);
  }

  @Get('records/:id')
  @Roles('OWNER', 'HR', 'FINANCE')
  @ApiOperation({ summary: 'Read an employee commission entry.' })
  recordDetail(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.service.record(r.membership, id);
  }

  @Patch('records/:id')
  @Roles('OWNER', 'HR', 'FINANCE')
  updateRecord(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() d: UpdateCommissionRecordDto,
  ) {
    return this.service.updateRecord(r.membership, id, d);
  }

  @Delete('records/:id')
  @Roles('OWNER', 'HR', 'FINANCE')
  deleteRecord(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.service.deleteRecord(r.membership, id);
  }

  @Post('records/:id/decision')
  @Roles('OWNER', 'HR', 'FINANCE')
  decideRecord(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() d: DecisionDto,
  ) {
    return this.service.decideRecord(r.membership, id, d);
  }

  @Post('records/:id/cancel')
  @Roles('OWNER', 'HR', 'FINANCE')
  cancelRecord(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.service.cancelRecord(r.membership, id);
  }
}
