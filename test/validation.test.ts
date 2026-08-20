import { describe, expect, it } from 'vitest';
import { businessMinutesBetween, dueAt, SlaHoursError, type BusinessCalendar } from '../src/index.js';

const NINE_TO_FIVE = { start: '09:00', end: '17:00' };
const NY: BusinessCalendar = {
  timeZone: 'America/New_York',
  hours: { mon: NINE_TO_FIVE, tue: NINE_TO_FIVE, wed: NINE_TO_FIVE, thu: NINE_TO_FIVE, fri: NINE_TO_FIVE },
};
const MON = Date.UTC(2026, 5, 1, 13, 0);

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(SlaHoursError);
    expect(error).toBeInstanceOf(Error);
    return (error as SlaHoursError).code;
  }
  throw new Error('expected the call to throw');
}

describe('timezone validation', () => {
  it('rejects a zone Intl does not know', () => {
    expect(codeOf(() => dueAt(MON, { hours: 1 }, { ...NY, timeZone: 'Not/AZone' }))).toBe('INVALID_TIMEZONE');
  });

  it('rejects an empty timezone rather than defaulting', () => {
    expect(codeOf(() => dueAt(MON, { hours: 1 }, { ...NY, timeZone: '' }))).toBe('INVALID_TIMEZONE');
  });

  it('rejects a non-string timezone', () => {
    expect(codeOf(() => dueAt(MON, { hours: 1 }, { ...NY, timeZone: undefined as unknown as string }))).toBe(
      'INVALID_TIMEZONE'
    );
  });
});

describe('hours validation', () => {
  it('rejects a calendar with no open weekday at validation time', () => {
    expect(codeOf(() => dueAt(MON, { hours: 1 }, { timeZone: 'UTC', hours: {} }))).toBe('INVALID_HOURS');
  });

  it('rejects misspelled weekday keys instead of treating the day as closed', () => {
    const cal = { timeZone: 'UTC', hours: { monday: NINE_TO_FIVE } } as unknown as BusinessCalendar;
    expect(codeOf(() => dueAt(MON, { hours: 1 }, cal))).toBe('INVALID_HOURS');
  });

  it('rejects single-digit hour strings', () => {
    const cal: BusinessCalendar = { timeZone: 'UTC', hours: { mon: { start: '9:00', end: '17:00' } } };
    expect(codeOf(() => dueAt(MON, { hours: 1 }, cal))).toBe('INVALID_HOURS');
  });

  it('rejects out-of-range times', () => {
    const cal: BusinessCalendar = { timeZone: 'UTC', hours: { mon: { start: '09:00', end: '25:00' } } };
    expect(codeOf(() => dueAt(MON, { hours: 1 }, cal))).toBe('INVALID_HOURS');
    const cal2: BusinessCalendar = { timeZone: 'UTC', hours: { mon: { start: '09:60', end: '17:00' } } };
    expect(codeOf(() => dueAt(MON, { hours: 1 }, cal2))).toBe('INVALID_HOURS');
  });

  it('rejects "24:00" as a start time', () => {
    const cal: BusinessCalendar = { timeZone: 'UTC', hours: { mon: { start: '24:00', end: '24:00' } } };
    expect(codeOf(() => dueAt(MON, { hours: 1 }, cal))).toBe('INVALID_HOURS');
  });

  it('rejects reversed and empty windows, including overnight shifts', () => {
    const reversed: BusinessCalendar = { timeZone: 'UTC', hours: { mon: { start: '17:00', end: '09:00' } } };
    expect(codeOf(() => dueAt(MON, { hours: 1 }, reversed))).toBe('INVALID_HOURS');
    const empty: BusinessCalendar = { timeZone: 'UTC', hours: { mon: { start: '09:00', end: '09:00' } } };
    expect(codeOf(() => dueAt(MON, { hours: 1 }, empty))).toBe('INVALID_HOURS');
  });

  it('rejects a day entry missing start or end', () => {
    const cal = { timeZone: 'UTC', hours: { mon: { start: '09:00' } } } as unknown as BusinessCalendar;
    expect(codeOf(() => dueAt(MON, { hours: 1 }, cal))).toBe('INVALID_HOURS');
  });
});

describe('holiday validation', () => {
  it('rejects non-array holidays', () => {
    const cal = { ...NY, holidays: '2026-12-25' } as unknown as BusinessCalendar;
    expect(codeOf(() => dueAt(MON, { hours: 1 }, cal))).toBe('INVALID_HOLIDAY');
  });

  it('rejects unpadded date strings', () => {
    expect(codeOf(() => dueAt(MON, { hours: 1 }, { ...NY, holidays: ['2026-6-1'] }))).toBe('INVALID_HOLIDAY');
  });

  it('rejects impossible dates instead of rolling them over', () => {
    expect(codeOf(() => dueAt(MON, { hours: 1 }, { ...NY, holidays: ['2026-02-30'] }))).toBe('INVALID_HOLIDAY');
  });

  it('accepts a leap day in a leap year and rejects it otherwise', () => {
    expect(dueAt(MON, { hours: 1 }, { ...NY, holidays: ['2028-02-29'] })).toBeInstanceOf(Date);
    expect(codeOf(() => dueAt(MON, { hours: 1 }, { ...NY, holidays: ['2026-02-29'] }))).toBe('INVALID_HOLIDAY');
  });
});

describe('duration validation', () => {
  it('rejects an empty duration object rather than assuming zero', () => {
    expect(codeOf(() => dueAt(MON, {}, NY))).toBe('INVALID_DURATION');
  });

  it('accepts an explicit zero', () => {
    expect(dueAt(MON, { minutes: 0 }, NY).getTime()).toBe(MON);
  });

  it('rejects negative durations', () => {
    expect(codeOf(() => dueAt(MON, { hours: -1 }, NY))).toBe('INVALID_DURATION');
  });

  it('rejects NaN and Infinity', () => {
    expect(codeOf(() => dueAt(MON, { hours: Number.NaN }, NY))).toBe('INVALID_DURATION');
    expect(codeOf(() => dueAt(MON, { minutes: Number.POSITIVE_INFINITY }, NY))).toBe('INVALID_DURATION');
  });

  it('rejects durations that look like a unit mistake', () => {
    // 4 hours expressed in milliseconds, passed as minutes.
    expect(codeOf(() => dueAt(MON, { minutes: 14_400_000 }, NY))).toBe('INVALID_DURATION');
  });

  it('rejects non-numeric fields', () => {
    expect(codeOf(() => dueAt(MON, { hours: '4' as unknown as number }, NY))).toBe('INVALID_DURATION');
  });
});

describe('instant validation', () => {
  it('rejects an invalid Date', () => {
    expect(codeOf(() => dueAt(new Date(Number.NaN), { hours: 1 }, NY))).toBe('INVALID_INSTANT');
  });

  it('rejects ISO strings because a bare wall time is not an instant', () => {
    expect(codeOf(() => dueAt('2026-03-06T16:00' as unknown as Date, { hours: 1 }, NY))).toBe('INVALID_INSTANT');
  });

  it('rejects non-finite epoch numbers', () => {
    expect(codeOf(() => dueAt(Number.NaN, { hours: 1 }, NY))).toBe('INVALID_INSTANT');
  });

  it('rejects a reversed range in businessMinutesBetween', () => {
    expect(codeOf(() => businessMinutesBetween(MON + 1000, MON, NY))).toBe('INVALID_RANGE');
  });
});

describe('calendars that never open', () => {
  it('throws NO_BUSINESS_TIME when holidays close every configured day forever', () => {
    // Every Monday for two years declared a holiday, on a Monday-only calendar.
    const holidays: string[] = [];
    for (let t = Date.UTC(2026, 0, 5); t <= Date.UTC(2027, 11, 31); t += 7 * 86_400_000) {
      const d = new Date(t);
      const y = d.getUTCFullYear();
      const m = String(d.getUTCMonth() + 1).padStart(2, '0');
      const day = String(d.getUTCDate()).padStart(2, '0');
      holidays.push(`${y}-${m}-${day}`);
    }
    const cal: BusinessCalendar = { timeZone: 'UTC', hours: { mon: NINE_TO_FIVE }, holidays };
    expect(codeOf(() => dueAt(Date.UTC(2026, 0, 6), { hours: 1 }, cal))).toBe('NO_BUSINESS_TIME');
  });
});
