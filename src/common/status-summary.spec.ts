import { makeStatusCounts, REQUEST_STATUS_VALUES } from './status-summary';

describe('status counts', () => {
  it('adds ALL as the sum of every status', () => {
    expect(makeStatusCounts(REQUEST_STATUS_VALUES, [3, 2, 1, 0, 4])).toEqual({
      PENDING: 3,
      APPROVED: 2,
      REJECTED: 1,
      CANCELLED: 0,
      PAID: 4,
      ALL: 10,
    });
  });

  it('counts missing values as zero', () => {
    expect(makeStatusCounts(['ACTIVE', 'INACTIVE'] as const)).toEqual({
      ACTIVE: 0,
      INACTIVE: 0,
      ALL: 0,
    });
  });
});
