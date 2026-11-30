import {
  normalizeLeavePolicyCode,
  normalizeLeavePolicyCodes,
} from './leave-policy-code';

describe('leave policy code normalization', () => {
  it('normalizes a single code for API and database matching', () => {
    expect(normalizeLeavePolicyCode('  test2 ')).toBe('TEST2');
  });

  it('trims, uppercases, removes blanks, and deduplicates assignments', () => {
    expect(normalizeLeavePolicyCodes(['AL', ' ml ', 'al', '  '])).toEqual([
      'AL',
      'ML',
    ]);
  });
});
