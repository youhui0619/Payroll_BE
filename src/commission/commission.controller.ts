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
import { Permission, TenantRequest } from '../auth/auth.decorators';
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
  @Permission('commission.approve')
  pendingRecords(
    @Req() r: TenantRequest,
    @Query() q: CommissionRecordQueryDto,
  ) {
    return this.service.listRecords(r.membership, q, true);
  }

  @Get('records')
  @Permission('commission.view')
  records(@Req() r: TenantRequest, @Query() q: CommissionRecordQueryDto) {
    return this.service.listRecords(r.membership, q);
  }

  @Post('records')
  @Permission('commission.manage')
  createRecord(@Req() r: TenantRequest, @Body() d: CommissionRecordDto) {
    return this.service.createRecord(r.membership, d, r.actor);
  }

  @Get('records/:id')
  @Permission('commission.view', 'commission.approve')
  @ApiOperation({ summary: 'Read an employee commission entry.' })
  recordDetail(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.service.record(r.membership, id);
  }

  @Patch('records/:id')
  @Permission('commission.manage')
  updateRecord(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() d: UpdateCommissionRecordDto,
  ) {
    return this.service.updateRecord(r.membership, id, d, r.actor);
  }

  @Delete('records/:id')
  @Permission('commission.manage')
  deleteRecord(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.service.deleteRecord(r.membership, id);
  }

  @Post('records/:id/decision')
  @Permission('commission.approve')
  decideRecord(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() d: DecisionDto,
  ) {
    return this.service.decideRecord(r.membership, id, d);
  }

  @Post('records/:id/cancel')
  @Permission('commission.manage')
  cancelRecord(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.service.cancelRecord(r.membership, id);
  }
}
