import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Permission, TenantRequest } from './auth.decorators';
import { RolesService } from './roles.service';
import {
  CreateRoleDto,
  RolePermissionsDto,
  RoleQueryDto,
  UpdateRoleDto,
} from './roles.dto';

@ApiBearerAuth()
@ApiTags('roles')
@Controller()
export class RolesController {
  constructor(private service: RolesService) {}

  @Get('permissions')
  @Permission('role.manage', 'user.manage', 'user.view')
  catalog() {
    return this.service.catalog();
  }

  @Get('roles')
  @Permission('role.manage', 'user.manage', 'user.view')
  list(@Req() r: TenantRequest, @Query() q: RoleQueryDto) {
    return this.service.list(r.membership, q);
  }

  @Get('roles/:id')
  @Permission('role.manage', 'user.manage', 'user.view')
  get(@Req() r: TenantRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.get(r.membership, id);
  }

  @Post('roles')
  @Permission('role.manage')
  create(@Req() r: TenantRequest, @Body() d: CreateRoleDto) {
    return this.service.create(r.membership, r.actor, d);
  }

  @Patch('roles/:id')
  @Permission('role.manage')
  update(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() d: UpdateRoleDto,
  ) {
    return this.service.update(r.membership, r.actor, id, d);
  }

  /** Switches the role between active and inactive. */
  @Post('roles/:id/deactivate')
  @Permission('role.manage')
  deactivate(@Req() r: TenantRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.toggleActive(r.membership, r.actor, id);
  }

  @Patch('roles/:id/permissions')
  @Permission('role.manage')
  setPermissions(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() d: RolePermissionsDto,
  ) {
    return this.service.setPermissions(r.membership, r.actor, id, d);
  }

  @Delete('roles/:id')
  @HttpCode(204)
  @Permission('role.manage')
  async remove(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    await this.service.remove(r.membership, id);
  }
}
