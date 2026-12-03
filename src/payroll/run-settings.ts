import { PayrollSettings, Prisma } from '@prisma/client';
import { fail } from '../common/domain';

export function payrollCalendar(year: number, month: number, settings: PayrollSettings) {
  if (settings.payrollFrequency !== 'MONTHLY')
    fail('PAYROLL_FREQUENCY_UNSUPPORTED', 'Monthly runs require monthly payroll settings.', 409);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const resolve = (value: string) => {
    const day = value === 'LAST_DAY' ? lastDay : Number(value);
    if (!Number.isInteger(day) || day < 1 || day > 31)
      fail('PAYROLL_SETTINGS_INVALID', 'Configure a valid payroll day.', 409);
    return new Date(Date.UTC(year, month - 1, Math.min(day, lastDay)));
  };
  return {
    cutoffDate: resolve(settings.payrollCutoffDay),
    scheduledPaymentDate: resolve(settings.scheduledPayDate),
  };
}

export async function settingsForRun(
  tx: Prisma.TransactionClient,
  run: { companyId: string; settingsSnapshot: Prisma.JsonValue },
  companyId: string,
) {
  if (!run.settingsSnapshot)
    return tx.payrollSettings.findUnique({ where: { companyId } });
  // Prisma serializes Decimal fields as strings in JSON snapshots.
  const settings = run.settingsSnapshot as unknown as PayrollSettings;
  const decimal = (value: Prisma.Decimal | null) =>
    value === null ? null : new Prisma.Decimal(value);
  return {
    ...settings,
    standardWorkingHoursPerDay: decimal(settings.standardWorkingHoursPerDay),
    normalWorkingDayMultiplier: decimal(settings.normalWorkingDayMultiplier),
    restDayOvertimeMultiplier: decimal(settings.restDayOvertimeMultiplier),
    publicHolidayOvertimeMultiplier: decimal(settings.publicHolidayOvertimeMultiplier),
  };
}
