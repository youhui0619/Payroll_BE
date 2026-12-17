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
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  Permission,
  ScopedPermission,
  OwnPermission,
  TenantRequest,
} from '../auth/auth.decorators';
import { DateRangeDto } from '../workforce/workforce.dto';
import {
  AttendanceAdjustmentDto,
  AttendanceAdjustmentQueryDto,
  AttendanceCorrectionDto,
  AttendanceCalendarQueryDto,
  ClockDto,
  ClockOutDto,
} from './attendance.dto';
import { AttendanceService } from './attendance.service';
import { AttendanceAdjustmentsService } from './attendance-adjustments.service';
import { DecisionDto } from '../common/domain';

@ApiBearerAuth()
@ApiTags('attendance')
@Controller('attendance')
export class AttendanceController {
  constructor(
    private service: AttendanceService,
    private adjustments: AttendanceAdjustmentsService,
  ) {}
  @OwnPermission('attendance.clock')
  @Post('clock-in')
  clockIn(@Req() r: TenantRequest, @Body() d: ClockDto) {
    return this.service.clock(r.membership, d.idempotencyKey, 'IN');
  }
  @OwnPermission('attendance.clock')
  @Post('clock-out')
  clockOut(@Req() r: TenantRequest, @Body() d: ClockOutDto) {
    return this.service.clock(r.membership, d.idempotencyKey, 'OUT', d.remark);
  }
  @OwnPermission('attendance.clock')
  @Get('me/status')
  status(@Req() r: TenantRequest) {
    return this.service.status(r.membership);
  }
  @OwnPermission('attendance.view')
  @Get('me/history')
  history(@Req() r: TenantRequest, @Query() q: DateRangeDto) {
    return this.service.history(r.membership, q);
  }
  @OwnPermission('attendance.view')
  @Get('me/calendar')
  calendarMe(@Req() r: TenantRequest, @Query() q: AttendanceCalendarQueryDto) {
    return this.service.calendar(r.membership, q);
  }
  @Get('employees/:employeeId/calendar')
  @Permission('attendance.view')
  employeeCalendar(
    @Req() r: TenantRequest,
    @Param('employeeId', ParseUUIDPipe) employeeId: string,
    @Query() q: AttendanceCalendarQueryDto,
  ) {
    return this.service.employeeCalendar(r.membership, employeeId, q);
  }
  @Get('calendar') @Permission('attendance.view') calendar(
    @Req() r: TenantRequest,
    @Query() q: AttendanceCalendarQueryDto,
  ) {
    return this.service.calendar(r.membership, q, true);
  }
  @Get() @Permission('attendance.view') all(
    @Req() r: TenantRequest,
    @Query() q: DateRangeDto,
  ) {
    return this.service.history(r.membership, q, true);
  }

  @OwnPermission('attendance.adjustment.apply')
  @Post('adjustments')
  createAdjustment(
    @Req() r: TenantRequest,
    @Body() d: AttendanceAdjustmentDto,
  ) {
    return this.adjustments.create(r.membership, d);
  }

  @OwnPermission('attendance.view')
  @Get('me/adjustments')
  ownAdjustments(
    @Req() r: TenantRequest,
    @Query() q: AttendanceAdjustmentQueryDto,
  ) {
    return this.adjustments.list(r.membership, q, true);
  }

  @ScopedPermission('attendance.adjustment.approve')
  @Get('adjustments/pending')
  pendingAdjustments(
    @Req() r: TenantRequest,
    @Query() q: AttendanceAdjustmentQueryDto,
  ) {
    return this.adjustments.pending(r.membership, q);
  }

  @Get('adjustments')
  @Permission('attendance.view', 'attendance.adjustment.approve')
  allAdjustments(
    @Req() r: TenantRequest,
    @Query() q: AttendanceAdjustmentQueryDto,
  ) {
    return this.adjustments.list(r.membership, q);
  }

  @ScopedPermission(
    'attendance.view',
    'attendance.adjustment.approve',
    'attendance.adjustment.apply',
  )
  @Get('adjustments/:id')
  detailAdjustment(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.adjustments.detail(r.membership, id);
  }

  @ScopedPermission('attendance.adjustment.approve')
  @Post('adjustments/:id/decision')
  decideAdjustment(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() d: DecisionDto,
  ) {
    return this.adjustments.decide(r.membership, id, d);
  }

  @Post('adjustments/correct')
  @Permission('attendance.correct')
  correctAdjustment(
    @Req() r: TenantRequest,
    @Body() d: AttendanceCorrectionDto,
  ) {
    return this.adjustments.correct(r.membership, d);
  }
}
