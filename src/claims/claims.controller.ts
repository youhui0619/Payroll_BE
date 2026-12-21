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
  Permission,
  ScopedPermission,
  OwnPermission,
  TenantRequest,
} from '../auth/auth.decorators';
import { PageDto } from '../common/page.dto';
import { DecisionDto } from '../common/domain';
import {
  ClaimTypeDto,
  ClaimDto,
  PayClaimDto,
  ClaimQueryDto,
} from './claims.dto';
import { ClaimsService } from './claims.service';

@ApiBearerAuth()
@ApiTags('claims')
@Controller('claims')
export class ClaimsController {
  constructor(private service: ClaimsService) {}
  @ScopedPermission(
    'claim.apply',
    'claim.apply_on_behalf',
    'claim.view',
    'claim.type.manage',
  )
  @Get('types')
  types(@Req() r: TenantRequest, @Query() q: PageDto) {
    return this.service.types(r.membership, q);
  }
  @ScopedPermission(
    'claim.apply',
    'claim.apply_on_behalf',
    'claim.view',
    'claim.type.manage',
  )
  @Get('types/:id')
  typeDetail(@Req() r: TenantRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.type(r.membership, id);
  }
  @Post('types') @Permission('claim.type.manage') type(
    @Req() r: TenantRequest,
    @Body() d: ClaimTypeDto,
  ) {
    return this.service.createType(r.membership, d);
  }
  @ScopedPermission('claim.apply', 'claim.apply_on_behalf')
  @Post()
  create(@Req() r: TenantRequest, @Body() d: ClaimDto) {
    return this.service.create(r.membership, r.actor, d);
  }
  @Patch('types/:id')
  @Permission('claim.type.manage')
  @ApiOperation({
    summary:
      'Replace claim type settings; submitted claims retain their policy snapshot.',
  })
  updateType(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() d: ClaimTypeDto,
  ) {
    return this.service.updateType(r.membership, id, d);
  }
  @Post('types/:id/deactivate')
  @Permission('claim.type.manage')
  deactivateType(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.service.deactivateType(r.membership, id);
  }
  @OwnPermission('claim.view')
  @Get('me')
  own(@Req() r: TenantRequest, @Query() q: ClaimQueryDto) {
    return this.service.list(r.membership, r.actor, q, 'own');
  }
  @Get() @ScopedPermission('claim.view') all(
    @Req() r: TenantRequest,
    @Query() q: ClaimQueryDto,
  ) {
    return this.service.list(r.membership, r.actor, q, 'all');
  }
  @ScopedPermission('claim.approve')
  @Get('pending')
  pending(@Req() r: TenantRequest, @Query() q: ClaimQueryDto) {
    return this.service.list(r.membership, r.actor, q, 'pending');
  }
  @ScopedPermission('claim.apply', 'claim.apply_on_behalf')
  @Post(':id/submit')
  submit(@Req() r: TenantRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.submit(r.membership, r.actor, id);
  }
  @ScopedPermission('claim.view', 'claim.approve', 'claim.pay')
  @Get(':id')
  @ApiOperation({
    summary: 'Read a claim, receipts and complete decision history.',
  })
  detail(@Req() r: TenantRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.detail(r.membership, r.actor, id);
  }
  @ScopedPermission('claim.apply', 'claim.apply_on_behalf')
  @Patch(':id')
  @ApiOperation({ summary: 'Claims are immutable after creation.' })
  edit(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() d: ClaimDto,
  ) {
    return this.service.edit(r.membership, id, d);
  }
  @ScopedPermission('claim.approve')
  @Post(':id/decision')
  decide(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() d: DecisionDto,
  ) {
    return this.service.decide(r.membership, r.actor, id, d);
  }
  @ScopedPermission('claim.apply', 'claim.apply_on_behalf')
  @Post(':id/cancel')
  cancel(@Req() r: TenantRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.cancel(r.membership, id);
  }
  @Post(':id/pay')
  @ScopedPermission('claim.pay')
  @ApiOperation({
    summary:
      'Mark an approved BANK_TRANSFER or CASH claim as paid. PAYROLL claims are paid with their payroll run.',
  })
  pay(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() d: PayClaimDto,
  ) {
    return this.service.pay(r.membership, r.actor, id, d);
  }
}
