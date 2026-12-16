import { PermissionScope, Prisma } from '@prisma/client';
import { PERMISSION_KEYS, PERMISSIONS, PermissionKey } from './permissions';

/**
 * Starter roles given to every company. They are ordinary roles: a company may
 * rename, edit or delete them. Nothing outside seeding refers to these keys.
 *
 * The migration `20261216100000_add_dynamic_roles` inserts the same sets in
 * SQL; `default-roles.spec.ts` checks the two stay in step.
 */
export type StarterRole = {
  key: string;
  name: string;
  description: string;
  /** Assigned to new employee logins. */
  defaultForNewUsers: boolean;
  permissions: { permission: PermissionKey; scope: PermissionScope }[];
};

/** Self-service grants every employee needs for their own records. */
const SELF_SERVICE: StarterRole['permissions'] = [
  { permission: 'attendance.clock', scope: 'OWN' },
  { permission: 'attendance.view', scope: 'OWN' },
  { permission: 'attendance.adjustment.apply', scope: 'OWN' },
  { permission: 'employee.view', scope: 'OWN' },
  { permission: 'leave.view', scope: 'OWN' },
  { permission: 'leave.apply', scope: 'OWN' },
  { permission: 'claim.view', scope: 'OWN' },
  { permission: 'claim.apply', scope: 'OWN' },
  { permission: 'overtime.view', scope: 'OWN' },
  { permission: 'overtime.apply', scope: 'OWN' },
  { permission: 'payslip.view', scope: 'OWN' },
];

/** Owner-only today; HR does not get them. */
const HR_EXCLUDED: ReadonlySet<PermissionKey> = new Set<PermissionKey>([
  'company.manage',
  'user.view',
  'user.manage',
  'role.manage',
  'payroll.settings.manage',
  'payroll.self_pay.manage',
  'statutory.manage',
]);

const hrPermissions: StarterRole['permissions'] = PERMISSION_KEYS.filter(
  (key) => !HR_EXCLUDED.has(key),
).map((permission) => ({
  permission,
  scope: PERMISSIONS[permission].kind === 'self' ? 'OWN' : 'COMPANY',
}));

export const STARTER_ROLES: readonly StarterRole[] = [
  {
    key: 'hr',
    name: 'HR',
    description: 'Company-wide HR and payroll administration.',
    defaultForNewUsers: false,
    permissions: hrPermissions,
  },
  {
    key: 'employee',
    name: 'Employee',
    description:
      'Self-service for your own attendance, leave, claims, overtime and payslips.',
    defaultForNewUsers: true,
    permissions: SELF_SERVICE,
  },
  {
    key: 'line_manager',
    name: 'Line Manager',
    description: 'View and approve requests from direct reports.',
    defaultForNewUsers: false,
    permissions: [
      'employee.view',
      'attendance.view',
      'attendance.adjustment.approve',
      'leave.view',
      'leave.approve',
      'claim.view',
      'claim.approve',
      'overtime.view',
      'overtime.approve',
    ].map((permission) => ({
      permission: permission as PermissionKey,
      scope: 'DIRECT_REPORTS' as const,
    })),
  },
];

/**
 * Creates any missing starter roles for a company. Existing roles with the
 * same key are left as the company edited them. Call when a company is created.
 */
export async function provisionStarterRoles(
  tx: Prisma.TransactionClient,
  companyId: string,
) {
  for (const starter of STARTER_ROLES) {
    const existing = await tx.role.findUnique({
      where: { companyId_key: { companyId, key: starter.key } },
      select: { id: true },
    });
    if (existing) continue;
    await tx.role.create({
      data: {
        companyId,
        key: starter.key,
        name: starter.name,
        description: starter.description,
        defaultForNewUsers: starter.defaultForNewUsers,
        permissions: { createMany: { data: starter.permissions } },
      },
    });
  }
}
