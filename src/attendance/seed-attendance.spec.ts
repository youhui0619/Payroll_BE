import { Prisma, PrismaClient } from '@prisma/client';
import { seedDate } from '../../prisma/seed-attendance';

describe('test attendance seed', () => {
  it('fills only missing scheduled days across overlapping runs', async () => {
    const companyId = 'test-company';
    const schedule = {
      active: true,
      effectiveFrom: new Date('2026-01-01'),
      effectiveTo: null,
      workingDays: [1, 2, 3, 4, 5],
      startMinute: 22 * 60,
      endMinute: 6 * 60,
      breakMinutes: 60,
    };
    const records = [
      {
        id: 'open-clock-in',
        employeeId: 'employee',
        date: new Date('2026-12-01'),
        clockOut: null,
      },
    ];
    const employee = {
      id: 'employee',
      schedule,
      employeeWorkSchedule: null,
      location: { state: 'KUALA LUMPUR' },
    };
    const tx = {
      employee: {
        findMany: jest.fn().mockImplementation(({ select }) => {
          const date = select.attendance.where.date as Date;
          return [
            {
              ...employee,
              attendance: records.filter((record) => +record.date === +date),
              leaveRequests: [],
            },
          ];
        }),
      },
      publicHoliday: { findMany: jest.fn().mockResolvedValue([]) },
      attendanceSession: {
        createMany: jest.fn().mockImplementation(({ data }) => {
          for (const row of data) records.push({ ...row, id: row.clockInKey });
          return { count: data.length };
        }),
      },
    };
    const transaction = jest.fn().mockImplementation((run) => run(tx));
    const db = { $transaction: transaction } as unknown as PrismaClient;
    const formatter = new Intl.DateTimeFormat('en', {
      timeZone: 'Asia/Kuala_Lumpur',
      timeZoneName: 'longOffset',
    });
    const run = (date: string) =>
      seedDate(db, companyId, new Date(date), formatter);

    await expect(run('2026-12-01')).resolves.toEqual({
      inserted: 0,
      existing: 1,
      excluded: 0,
    });
    await expect(run('2026-12-02')).resolves.toMatchObject({ inserted: 1 });
    await expect(run('2026-12-02')).resolves.toMatchObject({
      inserted: 0,
      existing: 1,
    });
    await expect(run('2026-12-03')).resolves.toMatchObject({ inserted: 1 });
    await expect(run('2026-12-05')).resolves.toMatchObject({ excluded: 1 });

    expect(records).toHaveLength(3);
    expect(records[0].clockOut).toBeNull();
    expect(records[1]).toMatchObject({
      clockIn: new Date('2026-12-02T14:00:00Z'),
      clockOut: new Date('2026-12-02T22:00:00Z'),
      durationMinutes: 480,
      hoursWorkedMinutes: 420,
      remark: 'Seeded test attendance',
    });
    expect(transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    });
    expect(tx.attendanceSession.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ companyId })],
      skipDuplicates: true,
    });
  });
});
