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
import { Permission, TenantRequest } from './auth.decorators';
import {
  CreateMemberDto,
  UserQueryDto,
  SetOwnerDto,
  UpdateMemberDto,
} from './memberships.dto';
import { MembershipsService } from './memberships.service';
import { AccountTokensService } from './account-tokens.service';
import { IssuePasswordResetDto } from './account-tokens.dto';
import { SetMemberPermissionsDto, SetMemberRolesDto } from './access.dto';

@ApiBearerAuth()
/**
 * Users of the company. Paths take the user id; the company membership that
 * holds their access stays internal.
 */
@ApiTags('users')
@Permission('user.manage')
@Controller('users')
export class MembershipsController {
  constructor(
    private service: MembershipsService,
    private accountTokens: AccountTokensService,
  ) {}
  @Permission('user.view', 'user.manage')
  @Get()
  list(@Req() r: TenantRequest, @Query() q: UserQueryDto) {
    return this.service.list(r.membership, q);
  }
  @Post() create(@Req() r: TenantRequest, @Body() d: CreateMemberDto) {
    return this.service.create(r.membership, r.actor, d);
  }
  @Permission('user.view', 'user.manage')
  @Get(':userId')
  async get(
    @Req() r: TenantRequest,
    @Param('userId', ParseUUIDPipe) userId: string,
  ) {
    return this.service.get(
      r.membership,
      await this.service.idFor(r.membership, userId),
    );
  }
  @Patch(':userId') async update(
    @Req() r: TenantRequest,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() d: UpdateMemberDto,
  ) {
    return this.service.update(
      r.membership,
      r.actor,
      await this.service.idFor(r.membership, userId),
      d,
    );
  }

  /** Switches the user between active and inactive. */
  @Post(':userId/deactivate') async deactivate(
    @Req() r: TenantRequest,
    @Param('userId', ParseUUIDPipe) userId: string,
  ) {
    return this.service.toggleActive(
      r.membership,
      r.actor,
      await this.service.idFor(r.membership, userId),
    );
  }

  /** Replaces the user's roles, each optionally limited to branches/departments. */
  @Patch(':userId/roles') async setRoles(
    @Req() r: TenantRequest,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() d: SetMemberRolesDto,
  ) {
    return this.service.setRoles(
      r.membership,
      r.actor,
      await this.service.idFor(r.membership, userId),
      d,
    );
  }

  /** Replaces the user's extra permissions (on top of their roles). */
  @Patch(':userId/permissions') async setPermissions(
    @Req() r: TenantRequest,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() d: SetMemberPermissionsDto,
  ) {
    return this.service.setPermissions(
      r.membership,
      r.actor,
      await this.service.idFor(r.membership, userId),
      d,
    );
  }

  /** Grants or removes owner. Owners only. */
  @Patch(':userId/owner') async setOwner(
    @Req() r: TenantRequest,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() d: SetOwnerDto,
  ) {
    return this.service.setOwner(
      r.membership,
      r.actor,
      await this.service.idFor(r.membership, userId),
      d,
    );
  }

  @Post(':userId/password-reset') async issuePasswordReset(
    @Req() r: TenantRequest,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() d: IssuePasswordResetDto,
  ) {
    return this.accountTokens.issuePasswordReset(
      r.membership,
      r.actor,
      await this.service.idFor(r.membership, userId),
      d.expiresInHours ?? 1,
    );
  }
}
