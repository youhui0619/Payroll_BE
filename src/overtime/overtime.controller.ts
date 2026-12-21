import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  ScopedPermission,
  OwnPermission,
  TenantRequest,
} from '../auth/auth.decorators';
import { DecisionDto } from '../common/domain';
import {
  OvertimeDto,
  OvertimeQueryDto,
  UpdateOvertimeDto,
} from './overtime.dto';
import { OvertimeService } from './overtime.service';

@ApiBearerAuth()
@ApiTags('overtime')
@Controller('overtime')
export class OvertimeController {
  constructor(private service: OvertimeService) {}

  @OwnPermission('overtime.view')
  @Get('me')
  own(@Req() r: TenantRequest, @Query() q: OvertimeQueryDto) {
    return this.service.list(r.membership, r.actor, q, 'own');
  }

  @ScopedPermission('overtime.approve')
  @Get('pending')
  pending(@Req() r: TenantRequest, @Query() q: OvertimeQueryDto) {
    return this.service.list(r.membership, r.actor, q, 'pending');
  }

  @ScopedPermission('overtime.view')
  @Get()
  all(@Req() r: TenantRequest, @Query() q: OvertimeQueryDto) {
    return this.service.list(r.membership, r.actor, q, 'all');
  }

  @ScopedPermission('overtime.apply', 'overtime.apply_on_behalf')
  @Post()
  create(@Req() r: TenantRequest, @Body() d: OvertimeDto) {
    return this.service.create(r.membership, r.actor, d);
  }

  @ScopedPermission('overtime.view', 'overtime.approve')
  @Get(':id')
  @ApiOperation({
    summary: 'Read an overtime request and supporting documents.',
  })
  detail(@Req() r: TenantRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.detail(r.membership, r.actor, id);
  }

  @ScopedPermission('overtime.apply', 'overtime.apply_on_behalf')
  @Patch(':id')
  edit(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() d: UpdateOvertimeDto,
  ) {
    return this.service.edit(r.membership, r.actor, id, d);
  }

  @ScopedPermission('overtime.apply', 'overtime.apply_on_behalf')
  @Post(':id/submit')
  submit(@Req() r: TenantRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.submit(r.membership, r.actor, id);
  }

  @ScopedPermission('overtime.approve')
  @Post(':id/decision')
  decide(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() d: DecisionDto,
  ) {
    return this.service.decide(r.membership, r.actor, id, d);
  }

  @ScopedPermission(
    'overtime.apply',
    'overtime.apply_on_behalf',
    'overtime.approve',
  )
  @Post(':id/cancel')
  cancel(@Req() r: TenantRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.cancel(r.membership, r.actor, id);
  }
}
