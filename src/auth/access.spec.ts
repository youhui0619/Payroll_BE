import { PermissionScope, Prisma } from '@prisma/client';
import {
  Actor,
  canGrant,
  coverage,
  coverageWhere,
  CoveredEmployee,
  covers,
  DepartmentNode,
  hasPermission,
  needsDepartments,
  validGrants,
  withSubDepartments,
} from './access';
import { PermissionKey } from './permissions';

// Departments: HQ > Sales > Sales-North ; Ops (headed by boss) ; cycle A <-> B
const departments: DepartmentNode[] = [
  { id: 'hq', parentDepartmentId: null, headOfDepartmentId: null },
  { id: 'sales', parentDepartmentId: 'hq', headOfDepartmentId: 'head' },
  { id: 'sales-n', parentDepartmentId: 'sales', headOfDepartmentId: null },
  { id: 'ops', parentDepartmentId: null, headOfDepartmentId: 'boss' },
  { id: 'cyc-a', parentDepartmentId: 'cyc-b', headOfDepartmentId: null },
  { id: 'cyc-b', parentDepartmentId: 'cyc-a', headOfDepartmentId: null },
];

const employees: CoveredEmployee[] = [
  { id: 'me', managerId: 'boss', departmentId: 'ops', locationId: 'branch-a' },
  {
    id: 'head',
    managerId: null,
    departmentId: 'sales',
    locationId: 'branch-a',
  },
  {
    id: 'report',
    managerId: 'me',
    departmentId: 'ops',
    locationId: 'branch-b',
  },
  {
    id: 'sales-a',
    managerId: 'head',
    departmentId: 'sales',
    locationId: 'branch-a',
  },
  {
    id: 'sales-b',
    managerId: 'head',
    departmentId: 'sales-n',
    locationId: 'branch-b',
  },
  { id: 'hq-c', managerId: null, departmentId: 'hq', locationId: 'branch-c' },
  {
    id: 'no-dept',
    managerId: null,
    departmentId: null,
    locationId: 'branch-a',
  },
  { id: 'no-loc', managerId: null, departmentId: 'sales', locationId: null },
];

function actor(
  grants: {
    permission?: PermissionKey;
    scope: PermissionScope;
    locationIds?: string[];
    departmentIds?: string[];
  }[],
  extra: Partial<Actor> = {},
): Actor {
  return {
    membershipId: 'm1',
    companyId: 'c1',
    userId: 'u1',
    employeeId: 'me',
    isOwner: false,
    grants: validGrants(
      grants.map((grant) => ({ permission: 'claim.approve', ...grant })),
    ),
    ...extra,
  };
}

/** Evaluates the subset of EmployeeWhereInput that coverageWhere produces. */
function evaluate(
  where: Prisma.EmployeeWhereInput,
  e: CoveredEmployee,
): boolean {
  const inList = (value: string | null, filter: unknown) =>
    value !== null && ((filter as { in: string[] }).in ?? []).includes(value);
  return Object.entries(where).every(([key, value]) => {
    switch (key) {
      case 'OR':
        return (value as Prisma.EmployeeWhereInput[]).some((w) =>
          evaluate(w, e),
        );
      case 'AND':
        return (value as Prisma.EmployeeWhereInput[]).every((w) =>
          evaluate(w, e),
        );
      case 'id':
        return typeof value === 'string' ? e.id === value : inList(e.id, value);
      case 'managerId':
        return e.managerId === value;
      case 'departmentId':
        return inList(e.departmentId, value);
      case 'locationId':
        return inList(e.locationId, value);
      default:
        throw new Error('Unexpected filter ' + key);
    }
  });
}

/** Ids covered, checked to be identical in memory and through the Prisma filter. */
function covered(a: Actor, permission: PermissionKey = 'claim.approve') {
  const scope = coverage(a, permission, departments);
  const inMemory = employees.filter((e) => covers(scope, e)).map((e) => e.id);
  const viaWhere = employees
    .filter((e) => evaluate(coverageWhere(scope), e))
    .map((e) => e.id);
  expect(viaWhere).toEqual(inMemory);
  return inMemory;
}

describe('access coverage', () => {
  it('reaches nobody without a grant', () => {
    expect(covered(actor([]))).toEqual([]);
    expect(hasPermission(actor([]), 'claim.approve')).toBe(false);
  });

  it('lets an owner reach everyone with any permission', () => {
    const owner = actor([], { isOwner: true });
    expect(hasPermission(owner, 'role.manage')).toBe(true);
    expect(covered(owner)).toHaveLength(employees.length);
  });

  it('OWN reaches only the actor, and nobody when no employee is linked', () => {
    expect(covered(actor([{ scope: 'OWN' }]))).toEqual(['me']);
    expect(covered(actor([{ scope: 'OWN' }], { employeeId: null }))).toEqual(
      [],
    );
  });

  it('DIRECT_REPORTS reaches employees managed by the actor', () => {
    expect(covered(actor([{ scope: 'DIRECT_REPORTS' }]))).toEqual(['report']);
  });

  it('HEADED_DEPARTMENTS reaches headed departments and their sub-departments', () => {
    const head = actor([{ scope: 'HEADED_DEPARTMENTS' }], {
      employeeId: 'head',
    });
    expect(covered(head)).toEqual(['head', 'sales-a', 'sales-b', 'no-loc']);
    expect(
      covered(
        actor([{ scope: 'HEADED_DEPARTMENTS' }], { employeeId: 'nobody' }),
      ),
    ).toEqual([]);
  });

  it('ASSIGNED with one branch reaches only that branch', () => {
    expect(
      covered(actor([{ scope: 'ASSIGNED', locationIds: ['branch-a'] }])),
    ).toEqual(['me', 'head', 'sales-a', 'no-dept']);
  });

  it('ASSIGNED with two branches reaches both', () => {
    expect(
      covered(
        actor([{ scope: 'ASSIGNED', locationIds: ['branch-a', 'branch-b'] }]),
      ),
    ).toEqual(['me', 'head', 'report', 'sales-a', 'sales-b', 'no-dept']);
  });

  it('ASSIGNED with nothing selected reaches every branch', () => {
    expect(coverage(actor([{ scope: 'ASSIGNED' }]), 'claim.approve').kind).toBe(
      'all',
    );
  });

  it('ASSIGNED with branch and department needs both to match', () => {
    expect(
      covered(
        actor([
          {
            scope: 'ASSIGNED',
            locationIds: ['branch-b'],
            departmentIds: ['sales'],
          },
        ]),
      ),
    ).toEqual(['sales-b']);
  });

  it('ASSIGNED departments include sub-departments and survive cycles', () => {
    expect(
      covered(actor([{ scope: 'ASSIGNED', departmentIds: ['hq'] }])),
    ).toEqual(['head', 'sales-a', 'sales-b', 'hq-c', 'no-loc']);
    expect([...withSubDepartments(['cyc-a'], departments)].sort()).toEqual([
      'cyc-a',
      'cyc-b',
    ]);
  });

  it('ASSIGNED to a deleted department reaches nobody rather than everyone', () => {
    expect(
      covered(actor([{ scope: 'ASSIGNED', departmentIds: ['gone'] }])),
    ).toEqual([]);
  });

  it('combines grants from several roles and extra permissions', () => {
    expect(
      covered(
        actor([
          { scope: 'ASSIGNED', locationIds: ['branch-c'] },
          { scope: 'DIRECT_REPORTS' },
        ]),
      ),
    ).toEqual(['report', 'hq-c']);
  });

  it('COMPANY wins over narrower grants', () => {
    expect(
      coverage(actor([{ scope: 'OWN' }, { scope: 'COMPANY' }]), 'claim.approve')
        .kind,
    ).toBe('all');
  });

  it('ignores grants for other permissions', () => {
    const a = actor([{ permission: 'leave.approve', scope: 'COMPANY' }]);
    expect(covered(a, 'claim.approve')).toEqual([]);
    expect(covered(a, 'leave.approve')).toHaveLength(employees.length);
  });

  it('drops unknown permissions and scopes the permission does not allow', () => {
    const grants = validGrants([
      { permission: 'gone.permission', scope: 'COMPANY' },
      { permission: 'payroll.run.pay', scope: 'OWN' },
      { permission: 'leave.apply', scope: 'COMPANY' },
      { permission: 'leave.apply', scope: 'OWN' },
    ]);
    expect(grants.map((g) => `${g.permission}@${g.scope}`)).toEqual([
      'leave.apply@OWN',
    ]);
  });

  it('loads departments only when the scope needs them', () => {
    expect(
      needsDepartments(actor([{ scope: 'COMPANY' }]), 'claim.approve'),
    ).toBe(false);
    expect(
      needsDepartments(
        actor([{ scope: 'ASSIGNED', locationIds: ['branch-a'] }]),
        'claim.approve',
      ),
    ).toBe(false);
    expect(
      needsDepartments(
        actor([{ scope: 'HEADED_DEPARTMENTS' }]),
        'claim.approve',
      ),
    ).toBe(true);
    expect(
      needsDepartments(
        actor([{ scope: 'ASSIGNED', departmentIds: ['hq'] }]),
        'claim.approve',
      ),
    ).toBe(true);
  });

  it('matches no employee through the filter when nothing is covered', () => {
    expect(coverageWhere({ kind: 'none' })).toEqual({ id: { in: [] } });
  });
});

describe('granting permissions to others', () => {
  it('lets an owner grant anything', () => {
    expect(
      canGrant(actor([], { isOwner: true }), 'role.manage', 'COMPANY'),
    ).toBe(true);
  });

  it('needs company-wide reach to grant beyond OWN', () => {
    const branchHr = actor([{ scope: 'ASSIGNED', locationIds: ['branch-a'] }]);
    expect(canGrant(branchHr, 'claim.approve', 'ASSIGNED')).toBe(false);
    expect(canGrant(branchHr, 'claim.approve', 'DIRECT_REPORTS')).toBe(false);
    const hr = actor([{ scope: 'COMPANY' }]);
    expect(canGrant(hr, 'claim.approve', 'ASSIGNED')).toBe(true);
    expect(
      canGrant(actor([{ scope: 'ASSIGNED' }]), 'claim.approve', 'COMPANY'),
    ).toBe(true);
  });

  it('lets a holder pass on an OWN grant', () => {
    const self = actor([{ permission: 'leave.apply', scope: 'OWN' }]);
    expect(canGrant(self, 'leave.apply', 'OWN')).toBe(true);
    expect(canGrant(self, 'claim.apply', 'OWN')).toBe(false);
  });
});
