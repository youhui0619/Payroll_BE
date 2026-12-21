import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiTags,
  ApiOperation,
  ApiOkResponse,
} from '@nestjs/swagger';
import {
  Permission,
  ScopedPermission,
  OwnPermission,
  TenantRequest,
} from '../auth/auth.decorators';
import { DecisionDto } from '../common/domain';
import {
  LeaveDto,
  LeavePolicyQueryDto,
  LeavePolicyDto,
  UpdateLeavePolicyDto,
  GrantDto,
  LeaveBalanceQueryDto,
  LeaveBalanceResponseDto,
  LeaveOverviewQueryDto,
  LeaveAccrualDto,
  LeaveApplicationQueryDto,
} from './leave.dto';
import { LeaveService } from './leave.service';

@ApiBearerAuth()
@ApiTags('leave')
@Controller('leave')
export class LeaveController {
  constructor(private service: LeaveService) {}
  @ScopedPermission(
    'leave.apply',
    'leave.apply_on_behalf',
    'leave.view',
    'leave.policy.manage',
  )
  @Get('policies')
  policies(@Req() r: TenantRequest, @Query() q: LeavePolicyQueryDto) {
    return this.service.policies(r.membership, q);
  }
  @ScopedPermission(
    'leave.apply',
    'leave.apply_on_behalf',
    'leave.view',
    'leave.policy.manage',
  )
  @Get('policies/:id')
  policyDetail(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.service.policy(r.membership, id);
  }
  @Post('policies')
  @Permission('leave.policy.manage')
  policy(@Req() r: TenantRequest, @Body() d: LeavePolicyDto) {
    return this.service.createPolicy(r.membership, d);
  }
  @Patch('policies/:id')
  @Permission('leave.policy.manage')
  updatePolicy(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() d: UpdateLeavePolicyDto,
  ) {
    return this.service.updatePolicy(r.membership, id, d);
  }
  @Post('policies/:id/deactivate')
  @Permission('leave.policy.manage')
  deactivatePolicy(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.service.deactivatePolicy(r.membership, id);
  }
  @Post('grants')
  @ScopedPermission('leave.entitlement.manage')
  grant(@Req() r: TenantRequest, @Body() d: GrantDto) {
    return this.service.grant(r.membership, r.actor, d);
  }
  @Post('accruals/run')
  @ScopedPermission('leave.entitlement.manage')
  accrue(@Req() r: TenantRequest, @Body() d: LeaveAccrualDto) {
    return this.service.accrue(r.membership, r.actor, d);
  }
  @OwnPermission('leave.view')
  @Get('me/balances')
  @ApiOkResponse({ type: LeaveBalanceResponseDto })
  @ApiOperation({
    summary: 'Read posted, reserved and available leave for one calendar year.',
  })
  balances(@Req() r: TenantRequest, @Query() q: LeaveBalanceQueryDto) {
    return this.service.balance(r.membership, r.actor, q);
  }
  @Get('employees/:id/balances')
  @ScopedPermission('leave.view', 'leave.approve')
  @ApiOkResponse({ type: LeaveBalanceResponseDto })
  @ApiOperation({
    summary: 'Read an employee leave balance in the authenticated company.',
  })
  employeeBalances(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() q: LeaveBalanceQueryDto,
  ) {
    return this.service.balance(r.membership, r.actor, q, id);
  }
  @Get('overview')
  @ScopedPermission('leave.view')
  @ApiOperation({
    summary: 'Read a paginated employee leave balance overview.',
  })
  overview(@Req() r: TenantRequest, @Query() q: LeaveOverviewQueryDto) {
    return this.service.overview(r.membership, r.actor, q);
  }
  @ScopedPermission('leave.view', 'leave.approve')
  @Get('applications/:id')
  @ApiOperation({
    summary: 'Read a leave application and retained reviewer decisions.',
  })
  detail(@Req() r: TenantRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.detail(r.membership, r.actor, id);
  }
  @ScopedPermission('leave.apply', 'leave.apply_on_behalf')
  @Patch('applications/:id')
  @ApiOperation({
    summary:
      'Update an employee-owned pending application; eligibility is recalculated.',
  })
  edit(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() d: LeaveDto,
  ) {
    return this.service.edit(r.membership, id, d);
  }
  @OwnPermission('leave.view')
  @Get('me/applications')
  own(@Req() r: TenantRequest, @Query() q: LeaveApplicationQueryDto) {
    return this.service.list(r.membership, r.actor, q);
  }
  @Get('employees/:id/applications')
  @ScopedPermission('leave.view')
  employeeApplications(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() q: LeaveApplicationQueryDto,
  ) {
    return this.service.list(r.membership, r.actor, q, false, id);
  }
  @Get('applications')
  @ScopedPermission('leave.view')
  all(@Req() r: TenantRequest, @Query() q: LeaveApplicationQueryDto) {
    return this.service.list(r.membership, r.actor, q, true);
  }
  @ScopedPermission('leave.approve')
  @Get('pending')
  pending(@Req() r: TenantRequest, @Query() q: LeaveApplicationQueryDto) {
    return this.service.pending(r.membership, r.actor, q);
  }
  @ScopedPermission('leave.apply', 'leave.apply_on_behalf')
  @Post('applications')
  create(@Req() r: TenantRequest, @Body() d: LeaveDto) {
    return this.service.create(r.membership, r.actor, d);
  }
  @ScopedPermission('leave.apply', 'leave.apply_on_behalf')
  @Post('applications/:id/submit')
  @ApiOperation({
    summary: 'Return a leave application created with its approval status',
    description:
      'Leave applications are submitted when created. This endpoint remains for client compatibility.',
  })
  submit(@Req() r: TenantRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.submit(r.membership, id);
  }
  @ScopedPermission('leave.approve')
  @Post('applications/:id/decision')
  decide(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() d: DecisionDto,
  ) {
    return this.service.decide(r.membership, r.actor, id, d);
  }
  @ScopedPermission('leave.apply', 'leave.apply_on_behalf', 'leave.approve')
  @Post('applications/:id/cancel')
  cancel(@Req() r: TenantRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.cancel(r.membership, r.actor, id);
  }
}
