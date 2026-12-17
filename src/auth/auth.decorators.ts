import { SetMetadata } from '@nestjs/common';
import { Request } from 'express';
import { Membership } from '@prisma/client';
import type { Actor } from './access';
import type { PermissionKey } from './permissions';

export const PUBLIC_KEY = 'public';
export const PERMISSION_KEY = 'permission';

/** What an endpoint needs: any one of the permissions, at the given reach. */
export type PermissionRequirement = {
  any: readonly PermissionKey[];
  /**
   * - `company`: held for every employee in the company.
   * - `scoped`: held at any scope; the service limits results to that scope.
   * - `own`: reaches the caller's own employee record (`me` endpoints).
   */
  reach: 'company' | 'scoped' | 'own';
};

export const Public = () => SetMetadata(PUBLIC_KEY, true);

/**
 * Requires at least one of the permissions company-wide. A method-level
 * decorator replaces a class-level one. Endpoints without one only need a
 * login.
 */
export const Permission = (...any: [PermissionKey, ...PermissionKey[]]) =>
  SetMetadata(PERMISSION_KEY, {
    any,
    reach: 'company',
  } satisfies PermissionRequirement);

/**
 * Requires at least one of the permissions at any scope. Only for endpoints
 * whose service limits the result to the employees that scope reaches.
 */
export const ScopedPermission = (...any: [PermissionKey, ...PermissionKey[]]) =>
  SetMetadata(PERMISSION_KEY, {
    any,
    reach: 'scoped',
  } satisfies PermissionRequirement);

/** Requires the permission to reach the caller's own employee record. */
export const OwnPermission = (permission: PermissionKey) =>
  SetMetadata(PERMISSION_KEY, {
    any: [permission],
    reach: 'own',
  } satisfies PermissionRequirement);

export type TenantRequest = Request & { membership: Membership; actor: Actor };
