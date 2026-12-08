import { NumberingService } from './numbering.service';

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
});
