import {
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import {
  Permission,
  OwnPermission,
  ScopedPermission,
  TenantRequest,
} from '../auth/auth.decorators';
import { AccessService } from '../auth/access.service';
import { CoveredEmployee, covers } from '../auth/access';
import { PermissionKey } from '../auth/permissions';
import { fail } from '../common/domain';
import { PageDto } from '../common/page.dto';
import {
  forbidSelfEmployeeChange,
  forbidSelfPayChange,
} from '../common/domain';
import {
  EmployeeAccountsService,
  CreateEmployeeAccountDto,
} from './employee-accounts.service';
import {
  CreateEmployeeDto,
  EmployeeQueryDto,
  UpdateEmployeeDto,
  SalaryDto,
  EmployeeLifecycleDto,
} from './employees.dto';
import { EmployeeImportDto } from './employee-import.dto';
import { EmployeesService } from './employees.service';
import { AccountTokensService } from '../auth/account-tokens.service';
import { InviteEmployeeAccountDto } from '../auth/account-tokens.dto';
import { AttendanceCalendarQueryDto } from '../attendance/attendance.dto';
import { AttendanceService } from '../attendance/attendance.service';

@ApiBearerAuth()
@ApiTags('employees')
@ScopedPermission('employee.manage')
@Controller('employees')
export class EmployeesController {
  constructor(
    private service: EmployeesService,
    private accounts: EmployeeAccountsService,
    private accountTokens: AccountTokensService,
    private attendance: AttendanceService,
    private access: AccessService,
  ) {}

  /** 404 unless one of the permissions reaches the employee, so other employees stay hidden. */
  private async reach(
    req: TenantRequest,
    employeeId: string,
    ...permissions: PermissionKey[]
  ) {
    for (const permission of permissions)
      if (await this.access.canFor(req.actor, permission, employeeId)) return;
    throw new NotFoundException();
  }

  /** The employee must stay inside the caller's employee.manage scope after the change. */
  private async keepInScope(req: TenantRequest, employee: CoveredEmployee) {
    const scope = await this.access.coverage(req.actor, 'employee.manage');
    if (!covers(scope, employee))
      fail(
        'OUTSIDE_SCOPE',
        'The employee would be outside the branches and departments you manage.',
        403,
      );
  }

  /** Changes to basic salary also need employee.salary.manage. */
  private async reachPay(
    req: TenantRequest,
    employee: CoveredEmployee,
    basicSalary: unknown,
  ) {
    if (basicSalary === undefined) return;
    const scope = await this.access.coverage(
      req.actor,
      'employee.salary.manage',
    );
    if (!covers(scope, employee))
      fail(
        'SALARY_NOT_ALLOWED',
        'You cannot set salary for this employee.',
        403,
      );
  }

  @Get('me') @OwnPermission('employee.view') me(@Req() req: TenantRequest) {
    return this.accounts.me(req.membership.companyId, req.membership.id);
  }
  @ScopedPermission('employee.account.manage')
  @Post(':id/account')
  async createAccount(
    @Req() req: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateEmployeeAccountDto,
  ) {
    await this.reach(req, id, 'employee.account.manage');
    return this.accounts.create(
      req.membership.companyId,
      id,
      dto,
      req.membership.userId,
    );
  }
  @ScopedPermission('employee.account.manage')
  @Post(':id/account/invite')
  async inviteAccount(
    @Req() req: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: InviteEmployeeAccountDto,
  ) {
    await this.reach(req, id, 'employee.account.manage');
    return this.accountTokens.invite(req.membership, id, dto);
  }
  @ScopedPermission('employee.view')
  @Get()
  async list(@Req() req: TenantRequest, @Query() q: EmployeeQueryDto) {
    return this.service.list(
      req.membership.companyId,
      q,
      await this.access.employeeWhere(req.actor, 'employee.view'),
    );
  }
  @Get('export.csv') @ScopedPermission('employee.export') async export(
    @Req() req: TenantRequest,
    @Query() q: EmployeeQueryDto,
    @Res() res: Response,
  ) {
    const scope = await this.access.employeeWhere(req.actor, 'employee.export');
    return this.service
      .exportCsv(req.membership, q, scope)
      .then((content) =>
        res.type('text/csv').attachment('employees.csv').send(content),
      );
  }
  /** Manager picker for employee forms; anyone who manages employees may use it. */
  @Get('managers')
  managers(@Req() req: TenantRequest, @Query() q: PageDto) {
    return this.service.managers(req.membership.companyId, q);
  }
  @Permission('employee.import')
  @Post('import/preview')
  importPreview(@Req() req: TenantRequest, @Body() dto: EmployeeImportDto) {
    return this.service.importPreview(req.membership.companyId, dto);
  }
  @Permission('employee.import')
  @Post('import/commit')
  importCommit(@Req() req: TenantRequest, @Body() dto: EmployeeImportDto) {
    return this.service.importCommit(req.membership, dto);
  }
  @ScopedPermission('employee.view', 'attendance.view')
  @Get(':id/calendar')
  async calendar(
    @Req() req: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() q: AttendanceCalendarQueryDto,
  ) {
    await this.reach(req, id, 'attendance.view', 'employee.view');
    return this.attendance.employeeCalendar(req.membership, id, q);
  }
  @ScopedPermission('employee.view')
  @Get(':id')
  async get(@Req() req: TenantRequest, @Param('id', ParseUUIDPipe) id: string) {
    await this.reach(req, id, 'employee.view');
    return this.service.get(req.membership.companyId, id, {
      includePay: await this.access.canFor(
        req.actor,
        'employee.salary.view',
        id,
      ),
    });
  }
  @Post() async create(
    @Req() req: TenantRequest,
    @Body() dto: CreateEmployeeDto,
  ) {
    const employee = {
      id: '',
      managerId: dto.managerId ?? null,
      departmentId: dto.departmentId ?? null,
      locationId: dto.locationId ?? null,
    };
    await this.keepInScope(req, employee);
    await this.reachPay(req, employee, dto.basicSalary);
    return this.service.create(req.membership.companyId, dto);
  }
  @Patch(':id') async update(
    @Req() req: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateEmployeeDto,
  ) {
    await this.reach(req, id, 'employee.manage');
    const current = await this.service.accessRecord(
      req.membership.companyId,
      id,
    );
    if (!current) throw new NotFoundException();
    const next = {
      id,
      managerId:
        dto.managerId !== undefined ? dto.managerId : current.managerId,
      departmentId:
        dto.departmentId !== undefined
          ? dto.departmentId
          : current.departmentId,
      locationId:
        dto.locationId !== undefined ? dto.locationId : current.locationId,
    };
    await this.keepInScope(req, next);
    await this.reachPay(req, current, dto.basicSalary);
    forbidSelfEmployeeChange(req.membership, id, dto, req.actor);
    return this.service.update(req.membership.companyId, id, dto);
  }
  @Post(':id/activate') async activate(
    @Req() req: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: EmployeeLifecycleDto,
  ) {
    await this.reach(req, id, 'employee.manage');
    return this.service.lifecycle(req.membership, id, 'ACTIVATE', dto);
  }
  @Post(':id/confirm') async confirm(
    @Req() req: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: EmployeeLifecycleDto,
  ) {
    await this.reach(req, id, 'employee.manage');
    return this.service.lifecycle(req.membership, id, 'CONFIRM', dto);
  }
  @Post(':id/resign') async resign(
    @Req() req: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: EmployeeLifecycleDto,
  ) {
    await this.reach(req, id, 'employee.manage');
    return this.service.lifecycle(req.membership, id, 'RESIGN', dto);
  }
  @Post(':id/terminate') async terminate(
    @Req() req: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: EmployeeLifecycleDto,
  ) {
    await this.reach(req, id, 'employee.manage');
    return this.service.lifecycle(req.membership, id, 'TERMINATE', dto);
  }
  @Post(':id/archive') async archive(
    @Req() req: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: EmployeeLifecycleDto,
  ) {
    await this.reach(req, id, 'employee.manage');
    return this.service.lifecycle(req.membership, id, 'ARCHIVE', dto);
  }
  @Get(':id/salaries') @ScopedPermission('employee.salary.view') async salaries(
    @Req() req: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() q: PageDto,
  ) {
    await this.reach(req, id, 'employee.salary.view');
    return this.service.salaries(req.membership.companyId, id, q);
  }
  @Post(':id/salaries')
  @ScopedPermission('employee.salary.manage')
  async addSalary(
    @Req() req: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SalaryDto,
  ) {
    await this.reach(req, id, 'employee.salary.manage');
    forbidSelfPayChange(req.membership, id, req.actor);
    return this.service.addSalary(req.membership.companyId, id, dto);
  }
}
