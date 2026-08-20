import { describe, expect, it } from 'vitest';
import { businessMinutesBetween, dueAt, SlaHoursError, type BusinessCalendar } from '../src/index.js';

const NINE_TO_FIVE = { start: '09:00', end: '17:00' };

function weekdays9to5(timeZone: string, holidays?: string[]): BusinessCalendar {
  return {
    timeZone,
    hours: { mon: NINE_TO_FIVE, tue: NINE_TO_FIVE, wed: NINE_TO_FIVE, thu: NINE_TO_FIVE, fri: NINE_TO_FIVE },
    ...(holidays ? { holidays } : {}),
  };
}

const NY = weekdays9to5('America/New_York');

/**
 * The naive implementation this library exists to displace: capture the
 * UTC offset once at the opening instant, translate everything to "wall
 * epoch" with that single offset, do all window math there, translate
 * back with the same offset. Inside a single offset regime it is exactly
 * right, which is why test suites with fixtures in one regime stay green.
 */
function naiveDueAt(openedMs: number, slaMs: number, fixedOffsetMs: number): number {
  const DAY = 86_400_000;
  const HOUR = 3_600_000;
  let wall = openedMs + fixedOffsetMs; // pretend wall clock is just shifted UTC
  let remaining = slaMs;
  for (;;) {
    const dayStart = Math.floor(wall / DAY) * DAY;
    const dow = new Date(dayStart).getUTCDay(); // 0 = Sunday
    if (dow >= 1 && dow <= 5) {
      const winStart = dayStart + 9 * HOUR;
      const winEnd = dayStart + 17 * HOUR;
      const from = Math.max(wall, winStart);
      if (from < winEnd) {
        const available = winEnd - from;
        if (remaining <= available) return from + remaining - fixedOffsetMs;
        remaining -= available;
      }
    }
    wall = dayStart + DAY;
  }
}

describe('spring forward, America/New_York, 2026-03-08', () => {
  // Fri 2026-03-06 16:00 EST is 21:00Z. A 4 business hour SLA consumes one
  // hour on Friday and must resume Monday 09:00 EDT, which is 13:00Z.
  const opened = Date.UTC(2026, 2, 6, 21, 0);

  it('resolves the headline case to Monday 12:00 EDT, not 13:00', () => {
    const due = dueAt(opened, { hours: 4 }, NY);
    expect(due.getTime()).toBe(Date.UTC(2026, 2, 9, 16, 0)); // 12:00 EDT
  });

  it('the naive fixed-offset implementation lands exactly one hour late', () => {
    const estOffset = -5 * 3_600_000; // offset in force when the ticket opened
    const naive = naiveDueAt(opened, 4 * 3_600_000, estOffset);
    expect(naive).toBe(Date.UTC(2026, 2, 9, 17, 0)); // a plausible looking 13:00 EDT
    expect(naive - dueAt(opened, { hours: 4 }, NY).getTime()).toBe(3_600_000);
  });

  it('the naive implementation agrees inside a single offset regime, which is why suites stay green', () => {
    // Same shape of ticket two weeks earlier: Fri 2026-02-20 16:00 EST, no
    // transition before the due day, so the shortcut is undetectable.
    const stableOpened = Date.UTC(2026, 1, 20, 21, 0);
    const naive = naiveDueAt(stableOpened, 4 * 3_600_000, -5 * 3_600_000);
    expect(naive).toBe(dueAt(stableOpened, { hours: 4 }, NY).getTime());
  });

  it('a multi-day SLA spanning the transition stays anchored to wall time', () => {
    // Fri 09:00 EST opening, 20 business hours: 8 Friday, 8 Monday, 4 Tuesday.
    const fri9 = Date.UTC(2026, 2, 6, 14, 0);
    const due = dueAt(fri9, { hours: 20 }, NY);
    expect(due.getTime()).toBe(Date.UTC(2026, 2, 10, 17, 0)); // Tue 13:00 EDT
  });

  it('a ticket opened on the weekend of the transition starts Monday 09:00 EDT', () => {
    const satNoon = Date.UTC(2026, 2, 7, 17, 0); // Sat 12:00 EST
    const due = dueAt(satNoon, { hours: 1 }, NY);
    expect(due.getTime()).toBe(Date.UTC(2026, 2, 9, 14, 0)); // Mon 10:00 EDT
  });

  it('businessMinutesBetween across the transition matches wall-clock expectations', () => {
    // Fri 09:00 EST through Mon 17:00 EDT is exactly two 8 hour days.
    const minutes = businessMinutesBetween(Date.UTC(2026, 2, 6, 14, 0), Date.UTC(2026, 2, 9, 21, 0), NY);
    expect(minutes).toBe(16 * 60);
  });
});

describe('fall back, America/New_York, 2026-11-01', () => {
  // Fri 2026-10-30 16:00 EDT is 20:00Z.
  const opened = Date.UTC(2026, 9, 30, 20, 0);

  it('resolves to Monday 12:00 EST, one hour later in UTC than the naive answer', () => {
    const due = dueAt(opened, { hours: 4 }, NY);
    expect(due.getTime()).toBe(Date.UTC(2026, 10, 2, 17, 0)); // Mon 12:00 EST
  });

  it('the naive fixed-offset implementation lands one hour early here', () => {
    const edtOffset = -4 * 3_600_000;
    const naive = naiveDueAt(opened, 4 * 3_600_000, edtOffset);
    expect(dueAt(opened, { hours: 4 }, NY).getTime() - naive).toBe(3_600_000);
  });
});

describe('other zones and transition dates', () => {
  it('Europe/London spring forward on 2026-03-29', () => {
    // Fri 2026-03-27 16:00 GMT, 4 business hours: 1 Friday, 3 from Monday
    // 09:00 BST (08:00Z), due 12:00 BST.
    const due = dueAt(Date.UTC(2026, 2, 27, 16, 0), { hours: 4 }, weekdays9to5('Europe/London'));
    expect(due.getTime()).toBe(Date.UTC(2026, 2, 30, 11, 0));
  });

  it('Australia/Sydney springs forward on 2026-10-04, southern hemisphere direction', () => {
    // Fri 2026-10-02 16:00 AEST (06:00Z), 4 business hours: due Monday
    // 12:00 AEDT, which is 01:00Z on October 5.
    const due = dueAt(Date.UTC(2026, 9, 2, 6, 0), { hours: 4 }, weekdays9to5('Australia/Sydney'));
    expect(due.getTime()).toBe(Date.UTC(2026, 9, 5, 1, 0));
  });

  it('Australia/Lord_Howe shifts by 30 minutes, not an hour', () => {
    // Fri 2026-10-02 16:00 at UTC+10:30 is 05:30Z. After the transition the
    // zone is UTC+11:00, so Monday 09:00 is 22:00Z the previous UTC day and
    // the due instant is Monday 12:00 at UTC+11:00.
    const due = dueAt(Date.UTC(2026, 9, 2, 5, 30), { hours: 4 }, weekdays9to5('Australia/Lord_Howe'));
    expect(due.getTime()).toBe(Date.UTC(2026, 9, 5, 1, 0));
  });

  it('Asia/Kolkata has a half-hour base offset and no DST', () => {
    // Wed 2026-03-04 16:30 IST (11:00Z), 2 business hours: 30 minutes
    // Wednesday, 90 minutes Thursday from 09:00 IST, due 10:30 IST.
    const due = dueAt(Date.UTC(2026, 2, 4, 11, 0), { hours: 2 }, weekdays9to5('Asia/Kolkata'));
    expect(due.getTime()).toBe(Date.UTC(2026, 2, 5, 5, 0));
  });

  it('a Monday holiday pushes resumption past the transition to Tuesday', () => {
    const cal = weekdays9to5('America/New_York', ['2026-03-09']);
    const due = dueAt(Date.UTC(2026, 2, 6, 21, 0), { hours: 4 }, cal);
    expect(due.getTime()).toBe(Date.UTC(2026, 2, 10, 16, 0)); // Tue 12:00 EDT
  });
});

describe('windows that physically contain the transition', () => {
  const noc: BusinessCalendar = {
    timeZone: 'America/New_York',
    hours: {
      mon: { start: '00:00', end: '08:00' },
      tue: { start: '00:00', end: '08:00' },
      wed: { start: '00:00', end: '08:00' },
      thu: { start: '00:00', end: '08:00' },
      fri: { start: '00:00', end: '08:00' },
      sat: { start: '00:00', end: '08:00' },
      sun: { start: '00:00', end: '08:00' },
    },
  };

  it('the spring-forward window holds 7 real hours, not 8', () => {
    // Sun 2026-03-08 00:00 EST is 05:00Z; 08:00 EDT is 12:00Z.
    const minutes = businessMinutesBetween(Date.UTC(2026, 2, 8, 5, 0), Date.UTC(2026, 2, 8, 12, 0), noc);
    expect(minutes).toBe(7 * 60);
  });

  it('the fall-back window holds 9 real hours', () => {
    // Sun 2026-11-01 00:00 EDT is 04:00Z; 08:00 EST is 13:00Z.
    const minutes = businessMinutesBetween(Date.UTC(2026, 10, 1, 4, 0), Date.UTC(2026, 10, 1, 13, 0), noc);
    expect(minutes).toBe(9 * 60);
  });

  it('an 8 hour SLA opened at the short window start spills into the next day', () => {
    // Only 7 real hours exist on Sunday, so the eighth accrues Monday from
    // 00:00 EDT (04:00Z) and the SLA is due 01:00 EDT Monday.
    const due = dueAt(Date.UTC(2026, 2, 8, 5, 0), { hours: 8 }, noc);
    expect(due.getTime()).toBe(Date.UTC(2026, 2, 9, 5, 0));
  });

  it('round-trips: elapsed business minutes at the due instant equal the SLA', () => {
    const opened = Date.UTC(2026, 2, 8, 5, 0);
    const due = dueAt(opened, { hours: 8 }, noc);
    expect(businessMinutesBetween(opened, due, noc)).toBe(8 * 60);
  });
});

describe('boundaries the transition deletes or repeats are refused', () => {
  function allDays(hours: { start: string; end: string }, timeZone: string): BusinessCalendar {
    return {
      timeZone,
      hours: { mon: hours, tue: hours, wed: hours, thu: hours, fri: hours, sat: hours, sun: hours },
    };
  }

  it('a window start inside the spring-forward gap throws NONEXISTENT_BOUNDARY', () => {
    const cal = allDays({ start: '02:30', end: '10:00' }, 'America/New_York');
    // Sat 2026-03-07 09:00 EST with 2 hours: one hour remains after
    // Saturday, so Sunday's window start at the deleted 02:30 is needed.
    let caught: unknown;
    try {
      dueAt(Date.UTC(2026, 2, 7, 14, 0), { hours: 2 }, cal);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SlaHoursError);
    expect((caught as SlaHoursError).code).toBe('NONEXISTENT_BOUNDARY');
  });

  it('a window start inside the fall-back overlap throws AMBIGUOUS_BOUNDARY', () => {
    const cal = allDays({ start: '01:30', end: '09:00' }, 'America/New_York');
    // Sat 2026-10-31 08:00 EDT with 2 hours: Sunday's window start at the
    // repeated 01:30 is needed.
    let caught: unknown;
    try {
      dueAt(Date.UTC(2026, 9, 31, 12, 0), { hours: 2 }, cal);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SlaHoursError);
    expect((caught as SlaHoursError).code).toBe('AMBIGUOUS_BOUNDARY');
  });

  it('the same calendars work on every other day of the year', () => {
    const gapCal = allDays({ start: '02:30', end: '10:00' }, 'America/New_York');
    // Sat 2026-03-14 09:00 EDT, one week after the transition.
    const due = dueAt(Date.UTC(2026, 2, 14, 13, 0), { hours: 2 }, gapCal);
    expect(due.getTime()).toBe(Date.UTC(2026, 2, 15, 7, 30)); // Sun 03:30 EDT
  });

  it('declaring the transition date a holiday is an accepted remedy', () => {
    const cal: BusinessCalendar = {
      timeZone: 'America/New_York',
      hours: {
        mon: { start: '02:30', end: '10:00' },
        sat: { start: '02:30', end: '10:00' },
        sun: { start: '02:30', end: '10:00' },
      },
      holidays: ['2026-03-08'],
    };
    const due = dueAt(Date.UTC(2026, 2, 7, 14, 0), { hours: 2 }, cal);
    // One hour Saturday, then Monday 02:30 EDT (06:30Z) plus one hour.
    expect(due.getTime()).toBe(Date.UTC(2026, 2, 9, 7, 30));
  });
});

describe('round trips through transition weeks', () => {
  const cases: Array<{ opened: number; hours: number }> = [
    { opened: Date.UTC(2026, 2, 6, 21, 0), hours: 4 },
    { opened: Date.UTC(2026, 2, 6, 14, 0), hours: 20 },
    { opened: Date.UTC(2026, 9, 30, 20, 0), hours: 4 },
    { opened: Date.UTC(2026, 2, 7, 17, 0), hours: 9 },
    { opened: Date.UTC(2026, 10, 1, 4, 0), hours: 12 },
  ];
  for (const { opened, hours } of cases) {
    it(`businessMinutesBetween(opened, dueAt(opened, ${hours}h)) equals ${hours * 60} minutes`, () => {
      const due = dueAt(opened, { hours }, NY);
      expect(businessMinutesBetween(opened, due, NY)).toBe(hours * 60);
    });
  }
});
