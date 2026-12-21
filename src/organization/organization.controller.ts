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
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Permission, TenantRequest } from '../auth/auth.decorators';
import {
  CompanyDto,
  DepartmentQueryDto,
  DepartmentDto,
  PositionQueryDto,
  PositionDto,
  UpdateDepartmentDto,
  UpdatePositionDto,
} from './organization.dto';
import { OrganizationService } from './organization.service';

@ApiBearerAuth()
@ApiTags('company')
@Permission('company.manage', 'organization.manage')
@Controller('company')
export class CompanyController {
  constructor(private service: OrganizationService) {}
  @Get() get(@Req() req: TenantRequest) {
    return this.service.company(req.membership.companyId);
  }
  @Patch()
  @Permission('company.manage')
  update(@Req() req: TenantRequest, @Body() dto: CompanyDto) {
    return this.service.updateCompany(req.membership.companyId, dto);
  }
}

@ApiBearerAuth()
@ApiTags('departments')
@Permission('organization.manage', 'employee.view', 'user.manage', 'user.view')
@Controller('departments')
export class DepartmentController {
  constructor(private service: OrganizationService) {}
  @Get() list(@Req() req: TenantRequest, @Query() q: DepartmentQueryDto) {
    return this.service.departments(req.membership.companyId, q);
  }
  @Get(':id') get(
    @Req() req: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.service.department(req.membership.companyId, id);
  }
  @Permission('organization.manage')
  @Post()
  create(@Req() req: TenantRequest, @Body() dto: DepartmentDto) {
    return this.service.createDepartment(req.membership.companyId, dto);
  }
  @Permission('organization.manage')
  @Patch(':id')
  update(
    @Req() req: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateDepartmentDto,
  ) {
    return this.service.updateDepartment(req.membership.companyId, id, dto);
  }
  @Permission('organization.manage')
  @Post(':id/deactivate')
  deactivate(
    @Req() req: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.service.deactivate(req.membership.companyId, id, 'department');
  }
}

@ApiBearerAuth()
@ApiTags('positions')
@Permission('organization.manage', 'employee.view', 'user.manage', 'user.view')
@Controller('positions')
export class PositionController {
  constructor(private service: OrganizationService) {}
  @Get() list(@Req() req: TenantRequest, @Query() q: PositionQueryDto) {
    return this.service.positions(req.membership.companyId, q);
  }
  @Permission('organization.manage')
  @Post()
  create(@Req() req: TenantRequest, @Body() dto: PositionDto) {
    return this.service.createPosition(req.membership.companyId, dto);
  }
  @Get(':id') get(
    @Req() req: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.service.position(req.membership.companyId, id);
  }
  @Permission('organization.manage')
  @Patch(':id')
  update(
    @Req() req: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdatePositionDto,
  ) {
    return this.service.updatePosition(req.membership.companyId, id, dto);
  }
  @Permission('organization.manage')
  @Post(':id/deactivate')
  deactivate(
    @Req() req: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.service.deactivate(req.membership.companyId, id, 'position');
  }
}
