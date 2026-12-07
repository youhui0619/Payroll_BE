import 'dotenv/config';
import { Prisma, PrismaClient, WorkSchedule } from '@prisma/client';
import { dateOnly, dateString } from '../src/common/domain';

const seedFrom = '2026-12-01';
const seedThrough = '2026-12-07';

const dayMs = 86_400_000;
const minuteMs = 60_000;
const weekdayNames = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
];

function parseDate(value: string) {
  const date = dateOnly(value);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    isNaN(+date) ||
    dateString(date) !== value
  ) {
    throw new Error(`Invalid date ${value}. Use YYYY-MM-DD.`);
  }
  return date;
}

function minuteOfDay(value: Prisma.JsonValue | undefined) {
  if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    return null;
  }
  const [hour, minute] = value.split(':').map(Number);
  return hour * 60 + minute;
}

function shiftForDate(
  date: Date,
  schedule: WorkSchedule | null,
  customDays: Prisma.JsonValue,
) {
  const weekday = date.getUTCDay();
  const config = customDays ?? schedule?.scheduleDays;
  if (config == null) {
    return schedule?.workingDays.includes(weekday) ? schedule : null;
  }

  const days = Array.isArray(config)
    ? config
    : typeof config === 'object' && Array.isArray(config.days)
      ? config.days
      : [];
  const day = days.find(
    (entry): entry is Prisma.JsonObject =>
      entry != null &&
      typeof entry === 'object' &&
      !Array.isArray(entry) &&
      entry.day === weekdayNames[weekday],
  );
  if (day?.isWorkingDay !== true) return null;

  const startMinute = minuteOfDay(day.startTime);
  const endMinute = minuteOfDay(day.endTime);
  if (startMinute === null || endMinute === null) return null;
  const breakStart = minuteOfDay(day.breakStartTime);
  const breakEnd = minuteOfDay(day.breakEndTime);
  const breakMinutes =
    breakStart === null || breakEnd === null
      ? 0
      : (breakEnd - breakStart + 1440) % 1440;
  return { startMinute, endMinute, breakMinutes };
}

function shiftInstant(localTime: number, formatter: Intl.DateTimeFormat) {
  // Treat the requested local date and time as UTC, then resolve its zone offset.
  let instant = localTime;
  for (let attempt = 0; attempt < 3; attempt++) {
    const offset = formatter
      .formatToParts(instant)
      .find((part) => part.type === 'timeZoneName')?.value;
    const match = /^GMT([+-])(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(offset ?? '');
    if (offset !== 'GMT' && !match) break;
    const offsetMs = match
      ? (match[1] === '-' ? -1 : 1) *
        (Number(match[2]) * 3600 +
          Number(match[3]) * 60 +
          Number(match[4] ?? 0)) *
        1000
      : 0;
    if (instant === localTime - offsetMs) return new Date(instant);
    instant = localTime - offsetMs;
  }
  throw new Error(
    `Cannot resolve ${new Date(localTime).toISOString().slice(0, 16)} in ${formatter.resolvedOptions().timeZone}.`,
  );
}

type EffectiveSchedule = {
  active: boolean;
  effectiveFrom: Date;
  effectiveTo: Date | null;
};

function effectiveOn<T extends EffectiveSchedule>(
  schedule: T | null,
  date: Date,
) {
  return schedule?.active &&
    schedule.effectiveFrom <= date &&
    (schedule.effectiveTo === null || schedule.effectiveTo >= date)
    ? schedule
    : null;
}

export async function seedDate(
  db: PrismaClient,
  companyId: string,
  date: Date,
  formatter: Intl.DateTimeFormat,
) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.$transaction(
        async (tx) => {
          const employees = await tx.employee.findMany({
            where: {
              companyId,
              active: true,
              joinedDate: { lte: date },
              OR: [
                { resignationDate: null },
                { resignationDate: { gte: date } },
              ],
            },
            select: {
              id: true,
              schedule: true,
              employeeWorkSchedule: true,
              location: { select: { state: true } },
              attendance: { where: { date }, select: { id: true }, take: 1 },
              leaveRequests: {
                where: {
                  status: 'APPROVED',
                  startDate: { lte: date },
                  endDate: { gte: date },
                },
                select: { id: true },
                take: 1,
              },
            },
          });
          const holidays = await tx.publicHoliday.findMany({
            where: {
              companyId,
              active: true,
              startDate: { lte: date },
              endDate: { gte: date },
            },
            select: { regions: true, states: true },
          });
          const rows: Prisma.AttendanceSessionCreateManyInput[] = [];
          let existing = 0;
          let excluded = 0;
          for (const employee of employees) {
            if (employee.attendance.length) {
              existing++;
              continue;
            }
            const shift = shiftForDate(
              date,
              effectiveOn(employee.schedule, date),
              effectiveOn(employee.employeeWorkSchedule, date)?.scheduleDays,
            );
            const holiday = holidays.some(({ regions, states }) => {
              const areas = regions.length ? regions : states;
              return !areas.length || areas.includes(employee.location?.state);
            });
            if (!shift || employee.leaveRequests.length || holiday) {
              excluded++;
              continue;
            }

            const endDayOffset =
              shift.endMinute <= shift.startMinute ? dayMs : 0;
            const clockIn = shiftInstant(
              +date + shift.startMinute * minuteMs,
              formatter,
            );
            const clockOut = shiftInstant(
              +date + endDayOffset + shift.endMinute * minuteMs,
              formatter,
            );
            const durationMinutes = Math.floor(
              (+clockOut - +clockIn) / minuteMs,
            );
            const key = `attendance-seed:${dateString(date)}`;
            rows.push({
              companyId,
              employeeId: employee.id,
              date,
              clockIn,
              clockOut,
              durationMinutes,
              hoursWorkedMinutes: Math.max(
                0,
                durationMinutes - shift.breakMinutes,
              ),
              remark: 'Seeded test attendance',
              clockInKey: `${key}:in`,
              clockOutKey: `${key}:out`,
            });
          }

          const inserted = rows.length
            ? (
                await tx.attendanceSession.createMany({
                  data: rows,
                  skipDuplicates: true,
                })
              ).count
            : 0;
          return {
            inserted,
            existing: existing + rows.length - inserted,
            excluded,
          };
        },
        { isolationLevel: 'Serializable' },
      );
    } catch (error) {
      if (
        attempt === 3 ||
        !(error instanceof Prisma.PrismaClientKnownRequestError) ||
        error.code !== 'P2034'
      )
        throw error;
    }
  }
}

async function main() {
  if (process.argv.length > 2)
    throw new Error(
      'Run npm run db:seed:attendance without arguments. Edit the date range in prisma/seed-attendance.ts.',
    );
  const start = parseDate(seedFrom);
  const end = parseDate(seedThrough);
  if (end < start)
    throw new Error('The end date must be on or after the start date.');
  const db = new PrismaClient();
  try {
    const companies = await db.company.findMany({
      take: 2,
      select: { id: true, name: true, timezone: true },
    });
    if (companies.length !== 1)
      throw new Error(
        'The database must contain exactly one company to seed attendance.',
      );
    const [company] = companies;
    const formatter = new Intl.DateTimeFormat('en', {
      timeZone: company.timezone,
      timeZoneName: 'longOffset',
    });
    console.log(
      `Seeding attendance for ${company.name} from ${seedFrom} through ${seedThrough}.`,
    );
    const totals = { inserted: 0, existing: 0, excluded: 0 };
    for (let day = +start; day <= +end; day += dayMs) {
      const result = await seedDate(db, company.id, new Date(day), formatter);
      totals.inserted += result.inserted;
      totals.existing += result.existing;
      totals.excluded += result.excluded;
    }
    console.log(
      `Inserted ${totals.inserted}. Skipped ${totals.existing} with existing attendance and ${totals.excluded} unscheduled, on leave, or on holiday.`,
    );
  } finally {
    await db.$disconnect();
  }
}

if (require.main === module) {
  void main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
