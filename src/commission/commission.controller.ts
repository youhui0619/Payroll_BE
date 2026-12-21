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
import { ScopedPermission, TenantRequest } from '../auth/auth.decorators';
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
  @ScopedPermission('commission.approve')
  pendingRecords(
    @Req() r: TenantRequest,
    @Query() q: CommissionRecordQueryDto,
  ) {
    return this.service.listRecords(r.membership, r.actor, q, true);
  }

  @Get('records')
  @ScopedPermission('commission.view')
  records(@Req() r: TenantRequest, @Query() q: CommissionRecordQueryDto) {
    return this.service.listRecords(r.membership, r.actor, q);
  }

  @Post('records')
  @ScopedPermission('commission.manage')
  createRecord(@Req() r: TenantRequest, @Body() d: CommissionRecordDto) {
    return this.service.createRecord(r.membership, r.actor, d);
  }

  @Get('records/:id')
  @ScopedPermission(
    'commission.view',
    'commission.approve',
    'commission.manage',
  )
  @ApiOperation({ summary: 'Read an employee commission entry.' })
  recordDetail(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.service.record(r.membership, r.actor, id);
  }

  @Patch('records/:id')
  @ScopedPermission('commission.manage')
  updateRecord(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() d: UpdateCommissionRecordDto,
  ) {
    return this.service.updateRecord(r.membership, r.actor, id, d);
  }

  @Delete('records/:id')
  @ScopedPermission('commission.manage')
  deleteRecord(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.service.deleteRecord(r.membership, r.actor, id);
  }

  @Post('records/:id/decision')
  @ScopedPermission('commission.approve')
  decideRecord(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() d: DecisionDto,
  ) {
    return this.service.decideRecord(r.membership, r.actor, id, d);
  }

  @Post('records/:id/cancel')
  @ScopedPermission('commission.manage')
  cancelRecord(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.service.cancelRecord(r.membership, r.actor, id);
  }
}
