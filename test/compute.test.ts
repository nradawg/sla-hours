import { describe, expect, it } from 'vitest';
import { businessMinutesBetween, dueAt, type BusinessCalendar } from '../src/index.js';

const NINE_TO_FIVE = { start: '09:00', end: '17:00' };
const NY: BusinessCalendar = {
  timeZone: 'America/New_York',
  hours: { mon: NINE_TO_FIVE, tue: NINE_TO_FIVE, wed: NINE_TO_FIVE, thu: NINE_TO_FIVE, fri: NINE_TO_FIVE },
};

// June 2026 has no US DST transition, so these tests isolate the walking
// logic from the transition handling exercised in dst.test.ts.
// 2026-06-01 is a Monday. EDT is UTC-4.
const MON_9AM = Date.UTC(2026, 5, 1, 13, 0);

describe('dueAt basic walking', () => {
  it('a same-day SLA lands inside the opening window', () => {
    expect(dueAt(MON_9AM, { hours: 3 }, NY).getTime()).toBe(Date.UTC(2026, 5, 1, 16, 0));
  });

  it('accepts a Date as well as epoch milliseconds', () => {
    expect(dueAt(new Date(MON_9AM), { hours: 3 }, NY).getTime()).toBe(Date.UTC(2026, 5, 1, 16, 0));
  });

  it('hours and minutes combine', () => {
    expect(dueAt(MON_9AM, { hours: 1, minutes: 30 }, NY).getTime()).toBe(Date.UTC(2026, 5, 1, 14, 30));
  });

  it('fractional minutes keep sub-minute precision', () => {
    expect(dueAt(MON_9AM, { minutes: 0.5 }, NY).getTime()).toBe(MON_9AM + 30_000);
  });

  it('an SLA that exactly fills the day is due at the window end instant', () => {
    expect(dueAt(MON_9AM, { hours: 8 }, NY).getTime()).toBe(Date.UTC(2026, 5, 1, 21, 0));
  });

  it('one minute more than a full day rolls to the next morning', () => {
    expect(dueAt(MON_9AM, { hours: 8, minutes: 1 }, NY).getTime()).toBe(Date.UTC(2026, 5, 2, 13, 1));
  });

  it('a 40 hour SLA from Monday open is due Friday close', () => {
    expect(dueAt(MON_9AM, { hours: 40 }, NY).getTime()).toBe(Date.UTC(2026, 5, 5, 21, 0));
  });

  it('a ticket opened before the window accrues nothing until open', () => {
    const mon6am = Date.UTC(2026, 5, 1, 10, 0);
    expect(dueAt(mon6am, { hours: 1 }, NY).getTime()).toBe(Date.UTC(2026, 5, 1, 14, 0));
  });

  it('a ticket opened exactly at close accrues nothing until the next day', () => {
    const mon5pm = Date.UTC(2026, 5, 1, 21, 0);
    expect(dueAt(mon5pm, { hours: 1 }, NY).getTime()).toBe(Date.UTC(2026, 5, 2, 14, 0));
  });

  it('a ticket opened on Saturday waits for Monday', () => {
    const sat = Date.UTC(2026, 5, 6, 15, 0);
    expect(dueAt(sat, { hours: 2 }, NY).getTime()).toBe(Date.UTC(2026, 5, 8, 15, 0));
  });

  it('zero duration inside a window returns the opening instant', () => {
    const midWindow = Date.UTC(2026, 5, 1, 15, 37);
    expect(dueAt(midWindow, { minutes: 0 }, NY).getTime()).toBe(midWindow);
  });

  it('zero duration outside a window clamps forward to the next window start', () => {
    const sat = Date.UTC(2026, 5, 6, 15, 0);
    expect(dueAt(sat, { minutes: 0 }, NY).getTime()).toBe(Date.UTC(2026, 5, 8, 13, 0));
  });

  it('holidays are skipped entirely', () => {
    const cal: BusinessCalendar = { ...NY, holidays: ['2026-06-02', '2026-06-03'] };
    // 10 hours from Monday 09:00: 8 Monday, then Thursday after two holidays.
    expect(dueAt(MON_9AM, { hours: 10 }, cal).getTime()).toBe(Date.UTC(2026, 5, 4, 15, 0));
  });

  it('weekend-only calendars work; weekday keys carry no special status', () => {
    const cal: BusinessCalendar = {
      timeZone: 'America/New_York',
      hours: { sat: { start: '10:00', end: '14:00' }, sun: { start: '10:00', end: '14:00' } },
    };
    // Monday 2026-06-01 opening, 5 hours: 4 on Saturday, 1 on Sunday.
    expect(dueAt(MON_9AM, { hours: 5 }, cal).getTime()).toBe(Date.UTC(2026, 5, 7, 15, 0));
  });

  it('an end of "24:00" means the window runs to the following midnight', () => {
    const cal: BusinessCalendar = {
      timeZone: 'America/New_York',
      hours: { mon: { start: '23:00', end: '24:00' }, tue: { start: '23:00', end: '24:00' } },
    };
    // Monday 23:30 EDT is 03:30Z Tuesday. 45 minutes: 30 remain Monday,
    // 15 accrue Tuesday 23:00, due 23:15 EDT Tuesday.
    const opened = Date.UTC(2026, 5, 2, 3, 30);
    expect(dueAt(opened, { minutes: 45 }, cal).getTime()).toBe(Date.UTC(2026, 5, 3, 3, 15));
  });
});

describe('businessMinutesBetween basic accounting', () => {
  it('a range inside one window is its plain length', () => {
    expect(businessMinutesBetween(MON_9AM, Date.UTC(2026, 5, 1, 16, 0), NY)).toBe(180);
  });

  it('an identical start and end is zero', () => {
    expect(businessMinutesBetween(MON_9AM, MON_9AM, NY)).toBe(0);
  });

  it('time outside windows contributes nothing', () => {
    // Monday 17:00 through Tuesday 09:00 spans no business time.
    expect(businessMinutesBetween(Date.UTC(2026, 5, 1, 21, 0), Date.UTC(2026, 5, 2, 13, 0), NY)).toBe(0);
  });

  it('a full week Monday open to Friday close is 40 hours', () => {
    expect(businessMinutesBetween(MON_9AM, Date.UTC(2026, 5, 5, 21, 0), NY)).toBe(2400);
  });

  it('partial overlap clamps at both ends', () => {
    // Monday 16:30 to Tuesday 09:45 is 30 + 45 minutes.
    expect(businessMinutesBetween(Date.UTC(2026, 5, 1, 20, 30), Date.UTC(2026, 5, 2, 13, 45), NY)).toBe(75);
  });

  it('a weekend-spanning range counts only the weekday windows', () => {
    // Friday 16:00 to Monday 10:00 is 60 + 60 minutes.
    expect(businessMinutesBetween(Date.UTC(2026, 5, 5, 20, 0), Date.UTC(2026, 5, 8, 14, 0), NY)).toBe(120);
  });

  it('holidays contribute nothing', () => {
    const cal: BusinessCalendar = { ...NY, holidays: ['2026-06-02'] };
    expect(businessMinutesBetween(MON_9AM, Date.UTC(2026, 5, 3, 21, 0), cal)).toBe(960);
  });

  it('returns fractional minutes at millisecond precision', () => {
    expect(businessMinutesBetween(MON_9AM, MON_9AM + 90_500, NY)).toBeCloseTo(1.5083, 3);
  });
});
