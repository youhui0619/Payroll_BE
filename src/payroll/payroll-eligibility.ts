import { Prisma } from '@prisma/client';

/** Employment statuses that end employment on `resignationDate`. */
export const LEAVER_STATUSES = ['RESIGNED', 'TERMINATED', 'RETIRED'];

type EmploymentFacts = {
  active: boolean;
  joinedDate: Date;
  employmentStatus: string | null;
  resignationDate: Date | null;
};

const period = (year: number, month: number) => ({
  start: new Date(Date.UTC(year, month - 1, 1)),
  next: new Date(Date.UTC(year, month, 1)),
});

/**
 * Employees whose employment overlaps the payroll month. `resignationDate` is
 * the last day of employment (inclusive). A leaver stays on the payroll for
 * the month containing that date even though the lifecycle command has
 * already made them inactive, so their final salary is paid.
 */
export function payrollEmployeeWhere(
  companyId: string,
  year: number,
  month: number,
): Prisma.EmployeeWhereInput {
  const { start, next } = period(year, month);
  return {
    companyId,
    joinedDate: { lt: next },
    AND: [
      { OR: [{ resignationDate: null }, { resignationDate: { gte: start } }] },
      {
        OR: [
          { active: true },
          {
            employmentStatus: { in: LEAVER_STATUSES },
            resignationDate: { not: null },
          },
        ],
      },
    ],
  };
}

/** In-memory twin of {@link payrollEmployeeWhere}. */
export function isPayrollEligible(
  employee: EmploymentFacts,
  year: number,
  month: number,
) {
  const { start, next } = period(year, month);
  if (employee.joinedDate >= next) return false;
  if (employee.resignationDate && employee.resignationDate < start)
    return false;
  return (
    employee.active ||
    (!!employee.resignationDate &&
      LEAVER_STATUSES.includes(employee.employmentStatus ?? ''))
  );
}

/** Last day of employment for salary proration, as YYYY-MM-DD. */
export function lastEmploymentDate(employee: { resignationDate: Date | null }) {
  return employee.resignationDate?.toISOString().slice(0, 10);
}

/** Exclusive end of employed days within a period ending before `next`. */
export function employedUntil(
  employee: { resignationDate: Date | null },
  next: Date,
) {
  if (!employee.resignationDate) return next;
  const dayAfter = new Date(employee.resignationDate.getTime() + 86400000);
  return dayAfter < next ? dayAfter : next;
}
