import { PermissionScope, Prisma } from '@prisma/client';
import { isPermissionKey, PermissionKey, scopeAllowed } from './permissions';

/**
 * One permission held by a member, from a role assignment or an extra grant.
 * locationIds/departmentIds only apply to scope ASSIGNED; empty means "all".
 */
export type Grant = {
  permission: PermissionKey;
  scope: PermissionScope;
  locationIds: readonly string[];
  departmentIds: readonly string[];
};

/** The signed-in member and everything they may do. */
export type Actor = {
  membershipId: string;
  companyId: string;
  userId: string;
  employeeId: string | null;
  isOwner: boolean;
  grants: readonly Grant[];
};

export type DepartmentNode = {
  id: string;
  parentDepartmentId: string | null;
  headOfDepartmentId: string | null;
};

export type CoveredEmployee = {
  id: string;
  managerId: string | null;
  departmentId: string | null;
  locationId: string | null;
};

/** One way a grant reaches employees. null in a unit filter means "any". */
type Rule =
  | { kind: 'employee'; employeeId: string }
  | { kind: 'reports'; managerId: string }
  | {
      kind: 'unit';
      departmentIds: ReadonlySet<string> | null;
      locationIds: ReadonlySet<string> | null;
    };

/** Employees a permission reaches: everyone, no one, or any matching rule. */
export type Coverage =
  { kind: 'all' } | { kind: 'none' } | { kind: 'some'; rules: readonly Rule[] };

/** Drops grants for permissions no longer in the catalog or with a scope the permission does not allow. */
export function validGrants(
  grants: readonly {
    permission: string;
    scope: PermissionScope;
    locationIds?: readonly string[];
    departmentIds?: readonly string[];
  }[],
): Grant[] {
  return grants.flatMap((grant) =>
    isPermissionKey(grant.permission) &&
    scopeAllowed(grant.permission, grant.scope)
      ? [
          {
            permission: grant.permission,
            scope: grant.scope,
            locationIds: grant.locationIds ?? [],
            departmentIds: grant.departmentIds ?? [],
          },
        ]
      : [],
  );
}

/** Whether the actor holds the permission at any scope. */
export function hasPermission(actor: Actor, permission: PermissionKey) {
  return (
    actor.isOwner ||
    actor.grants.some((grant) => grant.permission === permission)
  );
}

/** Whether resolving coverage for this permission needs the department tree. */
export function needsDepartments(actor: Actor, permission: PermissionKey) {
  return (
    !actor.isOwner &&
    actor.grants.some(
      (grant) =>
        grant.permission === permission &&
        (grant.scope === 'HEADED_DEPARTMENTS' ||
          (grant.scope === 'ASSIGNED' && grant.departmentIds.length > 0)),
    )
  );
}

/** The given departments plus all their sub-departments. */
export function withSubDepartments(
  roots: Iterable<string>,
  departments: readonly DepartmentNode[],
): Set<string> {
  const children = new Map<string, string[]>();
  for (const department of departments)
    if (department.parentDepartmentId)
      children.set(department.parentDepartmentId, [
        ...(children.get(department.parentDepartmentId) ?? []),
        department.id,
      ]);
  const known = new Set(departments.map((department) => department.id));
  const result = new Set<string>();
  const queue = [...roots].filter((id) => known.has(id));
  while (queue.length) {
    const id = queue.pop()!;
    if (result.has(id)) continue; // tolerates a cycle in bad data
    result.add(id);
    queue.push(...(children.get(id) ?? []));
  }
  return result;
}

/**
 * Which employees the actor reaches with a permission. `departments` is the
 * company's department tree; it is only read when needsDepartments() is true.
 */
export function coverage(
  actor: Actor,
  permission: PermissionKey,
  departments: readonly DepartmentNode[] = [],
): Coverage {
  if (actor.isOwner) return { kind: 'all' };
  const rules: Rule[] = [];
  for (const grant of actor.grants) {
    if (grant.permission !== permission) continue;
    switch (grant.scope) {
      case 'COMPANY':
        return { kind: 'all' };
      case 'OWN':
        if (actor.employeeId)
          rules.push({ kind: 'employee', employeeId: actor.employeeId });
        break;
      case 'DIRECT_REPORTS':
        if (actor.employeeId)
          rules.push({ kind: 'reports', managerId: actor.employeeId });
        break;
      case 'HEADED_DEPARTMENTS': {
        if (!actor.employeeId) break;
        const headed = departments
          .filter(
            (department) => department.headOfDepartmentId === actor.employeeId,
          )
          .map((department) => department.id);
        if (headed.length)
          rules.push({
            kind: 'unit',
            departmentIds: withSubDepartments(headed, departments),
            locationIds: null,
          });
        break;
      }
      case 'ASSIGNED': {
        const departmentIds = grant.departmentIds.length
          ? withSubDepartments(grant.departmentIds, departments)
          : null;
        const locationIds = grant.locationIds.length
          ? new Set(grant.locationIds)
          : null;
        if (!departmentIds && !locationIds) return { kind: 'all' };
        rules.push({ kind: 'unit', departmentIds, locationIds });
        break;
      }
    }
  }
  return rules.length ? { kind: 'some', rules } : { kind: 'none' };
}

function ruleMatches(rule: Rule, employee: CoveredEmployee) {
  switch (rule.kind) {
    case 'employee':
      return employee.id === rule.employeeId;
    case 'reports':
      return employee.managerId === rule.managerId;
    case 'unit':
      return (
        (!rule.departmentIds ||
          (!!employee.departmentId &&
            rule.departmentIds.has(employee.departmentId))) &&
        (!rule.locationIds ||
          (!!employee.locationId && rule.locationIds.has(employee.locationId)))
      );
  }
}

/** Whether the coverage includes this employee. */
export function covers(scope: Coverage, employee: CoveredEmployee) {
  if (scope.kind === 'all') return true;
  if (scope.kind === 'none') return false;
  return scope.rules.some((rule) => ruleMatches(rule, employee));
}

function ruleWhere(rule: Rule): Prisma.EmployeeWhereInput {
  switch (rule.kind) {
    case 'employee':
      return { id: rule.employeeId };
    case 'reports':
      return { managerId: rule.managerId };
    case 'unit':
      return {
        AND: [
          ...(rule.departmentIds
            ? [{ departmentId: { in: [...rule.departmentIds] } }]
            : []),
          ...(rule.locationIds
            ? [{ locationId: { in: [...rule.locationIds] } }]
            : []),
        ],
      };
  }
}

/**
 * Prisma filter for the employees the coverage includes; same result as
 * covers(). Combine with the company filter, e.g.
 * `{ companyId, ...coverageWhere(scope) }` or `{ employee: coverageWhere(scope) }`.
 */
export function coverageWhere(scope: Coverage): Prisma.EmployeeWhereInput {
  if (scope.kind === 'all') return {};
  if (scope.kind === 'none') return { id: { in: [] } };
  return { OR: scope.rules.map(ruleWhere) };
}

/** Holds the permission for every employee in the company. */
export function holdsCompanyWide(actor: Actor, permission: PermissionKey) {
  return (
    actor.isOwner ||
    actor.grants.some(
      (grant) =>
        grant.permission === permission &&
        (grant.scope === 'COMPANY' ||
          (grant.scope === 'ASSIGNED' &&
            !grant.locationIds.length &&
            !grant.departmentIds.length)),
    )
  );
}

/**
 * Whether the actor may hand this permission to someone else (in a role or as
 * an extra permission). Owners may grant anything. Others must hold the
 * permission themselves, and company-wide unless the grant is only `OWN`, so
 * nobody can give out more reach than they have.
 */
export function canGrant(
  actor: Actor,
  permission: PermissionKey,
  scope: PermissionScope,
) {
  if (actor.isOwner) return true;
  return scope === 'OWN'
    ? hasPermission(actor, permission)
    : holdsCompanyWide(actor, permission);
}
