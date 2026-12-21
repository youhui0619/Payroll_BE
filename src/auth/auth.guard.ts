import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { isUUID } from 'class-validator';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Database } from '../database.module';
import { Membership } from '@prisma/client';
import {
  PERMISSION_KEY,
  PermissionRequirement,
  PUBLIC_KEY,
  TenantRequest,
} from './auth.decorators';
import { AccessService } from './access.service';
import { holdsCompanyWide } from './access';

/**
 * Authenticates the bearer token, loads the member's permissions into
 * `req.actor`, and enforces `@Permission`, `@ScopedPermission` and
 * `@OwnPermission`.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private db: Database,
    private jwt: JwtService,
    private reflector: Reflector,
    private access: AccessService,
  ) {}
  async canActivate(ctx: ExecutionContext) {
    const targets = [ctx.getHandler(), ctx.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC_KEY, targets))
      return true;
    const req = ctx.switchToHttp().getRequest<TenantRequest>();
    const authorization = req.headers.authorization;
    if (!authorization?.startsWith('Bearer '))
      throw new UnauthorizedException();
    let token: {
      sub: string;
      membershipId: string;
      companyId: string;
      version: number;
    };
    try {
      token = await this.jwt.verifyAsync(authorization.slice(7), {
        algorithms: ['HS256'],
        issuer: 'payroll-api',
        audience: 'payroll-web',
      });
    } catch {
      throw new UnauthorizedException();
    }
    if (
      !token.sub ||
      !token.membershipId ||
      !token.companyId ||
      !Number.isInteger(token.version)
    )
      throw new UnauthorizedException();
    const membership = await this.db.membership.findFirst({
      where: {
        id: token.membershipId,
        userId: token.sub,
        companyId: token.companyId,
        active: true,
        company: { active: true },
        user: { active: true, tokenVersion: token.version },
      },
    });
    if (!membership) throw new UnauthorizedException();
    req.membership = membership as Membership;
    req.actor = await this.access.actor(req.membership);
    const required = this.reflector.getAllAndOverride<PermissionRequirement>(
      PERMISSION_KEY,
      targets,
    );
    if (!required) return true;
    if (required.reach === 'company') {
      if (
        required.any.some((permission) =>
          holdsCompanyWide(req.actor, permission),
        )
      )
        return true;
      throw new ForbiddenException();
    }
    const held = required.any.filter((permission) =>
      this.access.can(req.actor, permission),
    );
    if (!held.length) throw new ForbiddenException();
    if (required.reach === 'employee') {
      const employeeId = req.params?.[required.param ?? 'id'];
      // A malformed ID is left to the route's ParseUUIDPipe (400).
      if (!isUUID(employeeId ?? '')) return true;
      for (const permission of held)
        if (await this.access.canFor(req.actor, permission, employeeId))
          return true;
      throw new NotFoundException();
    }
    if (required.reach === 'own') {
      const employeeId = req.actor.employeeId;
      if (!employeeId) throw new ForbiddenException();
      for (const permission of held)
        if (await this.access.canFor(req.actor, permission, employeeId))
          return true;
      throw new ForbiddenException();
    }
    return true;
  }
}
