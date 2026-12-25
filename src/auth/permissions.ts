import { PermissionScope } from '@prisma/client';

/**
 * Permission catalog. Permissions are fixed in code; companies combine them
 * into roles. Code checks permissions only, never role names or keys.
 *
 * kind:
 * - `employee`: reaches employees, so it takes any scope.
 * - `self`: an action on your own records only (scope `OWN`).
 * - `company`: company-wide setting or process (scope `COMPANY`).
 */
type PermissionKind = 'employee' | 'self' | 'company';
type PermissionDefinition = {
  module: string;
  label: string;
  kind: PermissionKind;
};

const definitions = {
  // Admin
  'company.manage': {
    module: 'admin',
    label: 'Edit company profile',
    kind: 'company',
  },
  'user.view': {
    module: 'admin',
    label: 'View users and their access',
    kind: 'company',
  },
  'user.manage': {
    module: 'admin',
    label: 'Create users and assign roles and permissions',
    kind: 'company',
  },
  'role.manage': {
    module: 'admin',
    label: 'Create and edit roles',
    kind: 'company',
  },

  // Organization
  'organization.manage': {
    module: 'organization',
    label: 'Manage departments, positions, locations, schedules and holidays',
    kind: 'company',
  },

  // Employee
  'employee.view': {
    module: 'employee',
    label: 'View employee records',
    kind: 'employee',
  },
  'employee.manage': {
    module: 'employee',
    label: 'Create and edit employee records and lifecycle',
    kind: 'employee',
  },
  'employee.import': {
    module: 'employee',
    label: 'Import employees',
    kind: 'company',
  },
  'employee.export': {
    module: 'employee',
    label: 'Export employees',
    kind: 'employee',
  },
  'employee.account.manage': {
    module: 'employee',
    label: 'Create and invite employee logins',
    kind: 'employee',
  },
  'employee.salary.view': {
    module: 'employee',
    label: 'View salary history',
    kind: 'employee',
  },
  'employee.salary.manage': {
    module: 'employee',
    label: 'Add salary changes',
    kind: 'employee',
  },

  // Attendance
  'attendance.clock': {
    module: 'attendance',
    label: 'Clock in and out',
    kind: 'self',
  },
  'attendance.view': {
    module: 'attendance',
    label: 'View attendance',
    kind: 'employee',
  },
  'attendance.correct': {
    module: 'attendance',
    label: 'Correct attendance directly',
    kind: 'employee',
  },
  'attendance.adjustment.apply': {
    module: 'attendance',
    label: 'Request attendance adjustments',
    kind: 'self',
  },
  'attendance.adjustment.approve': {
    module: 'attendance',
    label: 'Approve attendance adjustments',
    kind: 'employee',
  },

  // Leave
  'leave.policy.manage': {
    module: 'leave',
    label: 'Manage leave policies',
    kind: 'company',
  },
  'leave.entitlement.manage': {
    module: 'leave',
    label: 'Grant leave and run accruals',
    kind: 'employee',
  },
  'leave.view': {
    module: 'leave',
    label: 'View leave applications and balances',
    kind: 'employee',
  },
  'leave.apply': { module: 'leave', label: 'Apply for leave', kind: 'self' },
  'leave.apply_on_behalf': {
    module: 'leave',
    label: 'Apply for leave on behalf of employees',
    kind: 'employee',
  },
  'leave.approve': {
    module: 'leave',
    label: 'Approve leave',
    kind: 'employee',
  },
  'leave.skip_approval': {
    module: 'leave',
    label: 'Skip approval when creating leave for others',
    kind: 'employee',
  },

  // Claim
  'claim.type.manage': {
    module: 'claim',
    label: 'Manage claim types',
    kind: 'company',
  },
  'claim.view': { module: 'claim', label: 'View claims', kind: 'employee' },
  'claim.apply': { module: 'claim', label: 'Submit claims', kind: 'self' },
  'claim.apply_on_behalf': {
    module: 'claim',
    label: 'Submit claims on behalf of employees',
    kind: 'employee',
  },
  'claim.approve': {
    module: 'claim',
    label: 'Approve claims',
    kind: 'employee',
  },
  'claim.skip_approval': {
    module: 'claim',
    label: 'Skip approval when creating claims for others',
    kind: 'employee',
  },
  'claim.pay': {
    module: 'claim',
    label: 'Mark claims as paid',
    kind: 'employee',
  },

  // Overtime
  'overtime.view': {
    module: 'overtime',
    label: 'View overtime requests',
    kind: 'employee',
  },
  'overtime.apply': {
    module: 'overtime',
    label: 'Request overtime',
    kind: 'self',
  },
  'overtime.apply_on_behalf': {
    module: 'overtime',
    label: 'Request overtime on behalf of employees',
    kind: 'employee',
  },
  'overtime.approve': {
    module: 'overtime',
    label: 'Approve overtime',
    kind: 'employee',
  },
  'overtime.skip_approval': {
    module: 'overtime',
    label: 'Skip approval when creating overtime for others',
    kind: 'employee',
  },

  // Commission
  'commission.view': {
    module: 'commission',
    label: 'View commission records',
    kind: 'employee',
  },
  'commission.manage': {
    module: 'commission',
    label: 'Create and edit commission records',
    kind: 'employee',
  },
  'commission.approve': {
    module: 'commission',
    label: 'Approve commission records',
    kind: 'employee',
  },
  'commission.skip_approval': {
    module: 'commission',
    label: 'Skip approval when creating commission records for others',
    kind: 'employee',
  },

  // Payroll
  'payroll.view': {
    module: 'payroll',
    label: 'View payroll runs and registers',
    kind: 'company',
  },
  'payroll.run.prepare': {
    module: 'payroll',
    label: 'Create runs, inputs, adjustments, allocations and calculate',
    kind: 'company',
  },
  'payroll.run.approve': {
    module: 'payroll',
    label: 'Approve and reopen payroll runs',
    kind: 'company',
  },
  'payroll.run.publish': {
    module: 'payroll',
    label: 'Publish payroll runs',
    kind: 'company',
  },
  'payroll.run.pay': {
    module: 'payroll',
    label: 'Mark payroll runs as paid',
    kind: 'company',
  },
  'payroll.settings.manage': {
    module: 'payroll',
    label: 'Manage payroll settings and components',
    kind: 'company',
  },
  'payroll.profile.view': {
    module: 'payroll',
    label: 'View payroll and tax profiles',
    kind: 'employee',
  },
  'payroll.profile.manage': {
    module: 'payroll',
    label: 'Edit payroll and tax profiles',
    kind: 'employee',
  },
  'payroll.self_pay.manage': {
    module: 'payroll',
    label: 'Change pay details on your own employee record',
    kind: 'self',
  },

  // Statutory
  'statutory.view': {
    module: 'statutory',
    label: 'View statutory rules and previews',
    kind: 'company',
  },
  'statutory.manage': {
    module: 'statutory',
    label: 'Import, activate and retire statutory rules',
    kind: 'company',
  },

  // Payslip
  'payslip.view': {
    module: 'payslip',
    label: 'View payslips',
    kind: 'employee',
  },

  // Reports
  'report.view': { module: 'report', label: 'View reports', kind: 'employee' },

  // Settings
  'settings.manage': {
    module: 'settings',
    label: 'Manage notification, regional, payslip and numbering settings',
    kind: 'company',
  },
} as const satisfies Record<string, PermissionDefinition>;

export type PermissionKey = keyof typeof definitions;

export const PERMISSIONS: Readonly<
  Record<PermissionKey, PermissionDefinition>
> = definitions;

export const PERMISSION_KEYS = Object.keys(definitions) as PermissionKey[];

const ALL_SCOPES: readonly PermissionScope[] = [
  'OWN',
  'DIRECT_REPORTS',
  'HEADED_DEPARTMENTS',
  'ASSIGNED',
  'COMPANY',
];

export function isPermissionKey(value: string): value is PermissionKey {
  return Object.prototype.hasOwnProperty.call(definitions, value);
}

/** Scopes a grant of this permission may use. */
export function allowedScopes(
  permission: PermissionKey,
): readonly PermissionScope[] {
  switch (definitions[permission].kind) {
    case 'employee':
      return ALL_SCOPES;
    case 'self':
      return ['OWN'];
    case 'company':
      return ['COMPANY'];
  }
}

/**
 * Scope used when a grant names no scope (server-side only, not
 * returned by the API):
 * OWN for self-service, COMPANY for company-wide keys, and ASSIGNED
 * for the rest, which covers everyone unless the role assignment picks
 * branches or departments.
 */
export function defaultScope(permission: PermissionKey): PermissionScope {
  switch (definitions[permission].kind) {
    case 'employee':
      return 'ASSIGNED';
    case 'self':
      return 'OWN';
    case 'company':
      return 'COMPANY';
  }
}

/** A permission as the API shows it, in `GET /permissions` and everywhere else. */
export type CatalogEntry = {
  key: PermissionKey;
  module: string;
  label: string;
  kind: PermissionDefinition['kind'];
  scopes: readonly PermissionScope[];
};

export function catalogEntry(key: PermissionKey): CatalogEntry {
  return {
    key,
    module: definitions[key].module,
    label: definitions[key].label,
    kind: definitions[key].kind,
    scopes: allowedScopes(key),
  };
}

/** Whether a grant of this permission may use the scope. */
export function scopeAllowed(
  permission: PermissionKey,
  scope: PermissionScope,
): boolean {
  return allowedScopes(permission).includes(scope);
}
