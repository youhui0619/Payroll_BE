import { summarize } from './access.service';
import { catalogEntry } from './permissions';

describe('access summary', () => {
  it('shows every permission in the GET /permissions shape', () => {
    const summary = summarize({
      isOwner: false,
      roleAssignments: [
        {
          id: 'assignment',
          role: {
            id: 'role',
            key: 'hr',
            name: 'HR',
            active: true,
            permissions: [
              { permission: 'leave.approve', scope: 'ASSIGNED' },
              { permission: 'retired.permission', scope: 'COMPANY' },
            ],
          },
          locations: [{ locationId: 'branch-a' }],
          departments: [],
        },
      ],
      extraPermissions: [
        {
          permission: 'claim.approve',
          scope: 'DIRECT_REPORTS',
          locations: [],
          departments: [],
        },
      ],
    } as any);
    expect(summary.extraPermissions).toEqual([
      {
        ...catalogEntry('claim.approve'),
        scope: 'DIRECT_REPORTS',
        locationIds: [],
        departmentIds: [],
      },
    ]);
    expect(summary.permissions).toEqual(
      expect.arrayContaining([
        {
          ...catalogEntry('leave.approve'),
          scope: 'ASSIGNED',
          locationIds: ['branch-a'],
          departmentIds: [],
        },
      ]),
    );
    // Keys no longer in the catalog are left out rather than shown half-filled.
    expect(
      summary.permissions.map((grant) => grant.key as string),
    ).not.toContain('retired.permission');
  });
});
