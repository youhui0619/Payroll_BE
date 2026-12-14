import { NumberingService, validateNumberFormat } from './numbering.service';

describe('NumberingService', () => {
  it('allocates a scoped counter and renders a leave reference', async () => {
    const tx: any = {
      companyNumberCounter: { upsert: jest.fn() },
    };
    tx.companyNumberCounter.upsert.mockResolvedValue({ currentValue: 12 });

    const result = await new NumberingService().generate({
      tx,
      companyId: 'company',
      counterType: 'LEAVE',
      scopeKey: 'annual-policy',
      format: '{LEAVE_CODE}-{YYYY}-{NUMBERING}',
      tokens: { LEAVE_CODE: 'AL', YYYY: 2026 },
    });

    expect(result).toBe('AL-2026-0012');
    expect(tx.companyNumberCounter.upsert).toHaveBeenCalledWith({
      where: {
        companyId_counterType_scopeKey: {
          companyId: 'company',
          counterType: 'LEAVE',
          scopeKey: 'annual-policy',
        },
      },
      create: {
        companyId: 'company',
        counterType: 'LEAVE',
        scopeKey: 'annual-policy',
        currentValue: 1,
      },
      update: { currentValue: { increment: 1 } },
      select: { currentValue: true },
    });
  });

  it('does not allocate a counter when the format has no numbering token', async () => {
    const tx: any = {
      companyNumberCounter: { upsert: jest.fn() },
    };

    const result = await new NumberingService().generate({
      tx,
      companyId: 'company',
      counterType: 'PAYSLIP',
      format: 'PAY-{YYYY}-{EMPLOYEE_ID}',
      tokens: { YYYY: 2026, EMPLOYEE_ID: 'EMP001' },
    });

    expect(result).toBe('PAY-2026-EMP001');
    expect(tx.companyNumberCounter.upsert).not.toHaveBeenCalled();
  });

  it('pads {NUMBERING:n} to the requested number of digits', async () => {
    const tx: any = { companyNumberCounter: { upsert: jest.fn() } };
    tx.companyNumberCounter.upsert.mockResolvedValue({ currentValue: 12 });

    const result = await new NumberingService().generate({
      tx,
      companyId: 'company',
      counterType: 'LEAVE',
      format: '{LEAVE_CODE}-{YYYY}-{NUMBERING:6}',
      tokens: { LEAVE_CODE: 'AL', YYYY: 2026 },
    });

    expect(result).toBe('AL-2026-000012');
  });

  it('never truncates a counter longer than the requested width', async () => {
    const tx: any = { companyNumberCounter: { upsert: jest.fn() } };
    tx.companyNumberCounter.upsert.mockResolvedValue({ currentValue: 12345 });

    const result = await new NumberingService().generate({
      tx,
      companyId: 'company',
      counterType: 'LEAVE',
      format: 'AL-{NUMBERING:3}',
    });

    expect(result).toBe('AL-12345');
  });

  it('rejects a digit width on other tokens or out of range', () => {
    expect(() => validateNumberFormat('{YYYY:2}-{NUMBERING}')).toThrow();
    expect(() => validateNumberFormat('AL-{NUMBERING:0}')).toThrow();
    expect(() => validateNumberFormat('AL-{NUMBERING:13}')).toThrow();
    expect(() => validateNumberFormat('AL-{NUMBERING:8}')).not.toThrow();
  });
});
