import { Prisma } from '@prisma/client';
import { accessSelect, summarize } from './access.service';

export const membershipSelection = {
  id: true,
  companyId: true,
  userId: true,
  employeeId: true,
  active: true,
  user: { select: { email: true, fullName: true } },
  employee: { select: { employeeNo: true, name: true } },
  ...accessSelect,
} satisfies Prisma.MembershipSelect;

type MembershipRow = Prisma.MembershipGetPayload<{
  select: typeof membershipSelection;
}>;

/** API view of a member: identity plus owner flag, roles, extra and effective permissions. */
export function membershipView(row: MembershipRow) {
  return {
    id: row.id,
    companyId: row.companyId,
    userId: row.userId,
    employeeId: row.employeeId,
    employee: row.employee,
    active: row.active,
    user: row.user,
    ...summarize(row),
  };
}
