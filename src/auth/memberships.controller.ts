import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Permission, TenantRequest } from './auth.decorators';
import {
  CreateMemberDto,
  MembershipQueryDto,
  SetOwnerDto,
  UpdateMemberDto,
} from './memberships.dto';
import { MembershipsService } from './memberships.service';
import { AccountTokensService } from './account-tokens.service';
import { IssuePasswordResetDto } from './account-tokens.dto';
import { SetMemberPermissionsDto, SetMemberRolesDto } from './access.dto';

@ApiBearerAuth()
@ApiTags('memberships')
@Permission('user.manage')
@Controller('memberships')
export class MembershipsController {
  constructor(
    private service: MembershipsService,
    private accountTokens: AccountTokensService,
  ) {}
  @Permission('user.view', 'user.manage')
  @Get()
  list(@Req() r: TenantRequest, @Query() q: MembershipQueryDto) {
    return this.service.list(r.membership, q);
  }
  @Post() create(@Req() r: TenantRequest, @Body() d: CreateMemberDto) {
    return this.service.create(r.membership, r.actor, d);
  }
  @Permission('user.view', 'user.manage')
  @Get(':id')
  get(@Req() r: TenantRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.get(r.membership, id);
  }
  @Patch(':id') update(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() d: UpdateMemberDto,
  ) {
    return this.service.update(r.membership, r.actor, id, d);
  }

  /** Replaces the member's roles, each optionally limited to branches/departments. */
  @Put(':id/roles') setRoles(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() d: SetMemberRolesDto,
  ) {
    return this.service.setRoles(r.membership, r.actor, id, d);
  }

  /** Replaces the member's extra permissions (on top of their roles). */
  @Put(':id/permissions') setPermissions(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() d: SetMemberPermissionsDto,
  ) {
    return this.service.setPermissions(r.membership, r.actor, id, d);
  }

  /** Grants or removes owner. Owners only. */
  @Patch(':id/owner') setOwner(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() d: SetOwnerDto,
  ) {
    return this.service.setOwner(r.membership, r.actor, id, d);
  }

  @Post(':id/password-reset') issuePasswordReset(
    @Req() r: TenantRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() d: IssuePasswordResetDto,
  ) {
    return this.accountTokens.issuePasswordReset(
      r.membership,
      r.actor,
      id,
      d.expiresInHours ?? 1,
    );
  }
}
