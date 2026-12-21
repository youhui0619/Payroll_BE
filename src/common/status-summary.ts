export const ACTIVE_STATUS_VALUES = ['ACTIVE', 'INACTIVE'] as const;

export const REQUEST_STATUS_VALUES = [
  'PENDING',
  'APPROVED',
  'REJECTED',
  'CANCELLED',
  'PAID',
] as const;

export const LEAVE_STATUS_VALUES = [
  'PENDING',
  'APPROVED',
  'REJECTED',
  'CANCELLED',
  'PAID',
] as const;

export const PAYROLL_STATUS_VALUES = [
  'DRAFT',
  'CALCULATED',
  'APPROVED',
  'PUBLISHED',
  'PAID',
] as const;

export const FILE_SCAN_STATUS_VALUES = [
  'UNSCANNED',
  'CLEAN',
  'INFECTED',
] as const;

/**
 * Count per status, plus `ALL`: the sum across the statuses. Each status is
 * counted with the same filters apart from status, and every list covers all
 * of its field's values, so `ALL` is the unfiltered-by-status total.
 */
export function makeStatusCounts<T extends string>(
  statuses: readonly T[],
  counts: readonly number[] = [],
): Record<T | 'ALL', number> {
  const values = statuses.map((_, index) => counts[index] ?? 0);
  return {
    ...(Object.fromEntries(
      statuses.map((status, index) => [status, values[index]]),
    ) as Record<T, number>),
    ALL: values.reduce((sum, value) => sum + value, 0),
  };
}
