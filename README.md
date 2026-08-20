# sla-hours

Compute when an SLA measured in business hours comes due, across multi-day spans, weekends, holiday calendars, and DST transitions in the tenant's timezone. Zero runtime dependencies; the IANA timezone data comes from the `Intl` implementation Node already ships.

```ts
import { dueAt, businessMinutesBetween } from 'sla-hours';

const calendar = {
  timeZone: 'America/New_York',
  hours: {
    mon: { start: '09:00', end: '17:00' },
    tue: { start: '09:00', end: '17:00' },
    wed: { start: '09:00', end: '17:00' },
    thu: { start: '09:00', end: '17:00' },
    fri: { start: '09:00', end: '17:00' },
  },
  holidays: ['2026-05-25', '2026-07-03'],
};

dueAt(new Date('2026-03-06T21:00:00Z'), { hours: 4 }, calendar);
// => 2026-03-09T16:00:00.000Z, which is Monday 12:00 EDT

businessMinutesBetween(openedAt, new Date(), calendar);
// => elapsed business minutes, for breach dashboards
```

`dueAt` takes an instant (a `Date` or epoch milliseconds), a duration (`{ hours?, minutes? }`), and a calendar, and returns the due instant as a `Date`. `businessMinutesBetween` is the inverse view: for any opening and duration, the elapsed business minutes at the due instant equal the duration.

## The bug this library is built around

Take a 4 business hour SLA opened Friday 2026-03-06 at 16:00 in America/New_York, on a Monday-to-Friday 09:00-17:00 calendar. One hour accrues Friday, then the clock stops until Monday 09:00 wall time.

The tempting implementation derives Monday's window from Friday's: capture Friday's UTC offset (or Friday's window start epoch), and compute Monday 09:00 as Friday 09:00 EST plus 72 hours. That lands on 14:00Z. But March 8 is the spring-forward date, so 14:00Z on Monday is 10:00 EDT, not 09:00. The remaining three hours are then counted from an instant one hour too late, and the SLA comes out due at 2026-03-09T13:00 local instead of 12:00.

The failure has two properties that make it survive in production:

1. **The wrong answer is plausible.** 13:00 on a Monday is a perfectly ordinary business-hour timestamp. Nothing about it looks broken; every ticket opened in a transition week is simply due one hour late (or, in the fall, one hour early).
2. **Test suites whose fixtures sit inside a single offset regime stay green.** The fixed-offset shortcut is exactly correct whenever no transition falls between the opening day and the due day, which is roughly 50 weeks of the year. This repo's test suite contains the naive implementation inline and asserts that it agrees with `dueAt` in a stable week and disagrees by exactly one hour across both 2026 transitions.

### How this library avoids it

The rule, enforced structurally in `src/tz.ts` and `src/calendar.ts`: **a UTC offset is a fact about one instant, never a conversion tool for another.** No code path derives a future instant by adding an offset, a window, or a day-length captured at a different instant.

Instead, the walk in `dueAt` advances by civil date. For each candidate day it asks `windowForDay` for that day's window, and `windowForDay` resolves that day's own wall-clock boundaries ("09:00 on 2026-03-09") against the zone rules in force on that day. Monday's window is computed from Monday, so a transition on Sunday cannot leak into it. Advancing "one day" is done in pure calendar arithmetic on the civil date, never by adding 86,400,000 to an epoch, because a zone's day can be 23 or 25 hours long (or 23.5 on Lord Howe Island, which shifts by 30 minutes and is in the test suite).

Resolving a wall time to an epoch instant is itself not a function, and the code treats it that way. `resolveWall` probes the zone's offset a day before, at, and a day after the target, verifies each candidate by mapping it back to a wall reading, and reports one of three outcomes: `unique`, `gap` (the wall time was deleted by a spring-forward), or `ambiguous` (repeated by a fall-back).

### Refusing instead of guessing

When a configured window boundary lands in a gap or an ambiguous hour (for example a `02:30` start on the night the clock jumps from 02:00 to 03:00), there is no correct instant to substitute, only guesses one clock-jump apart. `dueAt` throws an `SlaHoursError` with code `NONEXISTENT_BOUNDARY` or `AMBIGUOUS_BOUNDARY`, naming the date, the wall time, the zone, and the two available remedies (declare the date a holiday, or move the boundary). The same philosophy applies at the edges of the API: unknown timezones, misspelled weekday keys, `9:00` instead of `09:00`, impossible holiday dates, empty duration objects, string instants, and reversed ranges are all rejected with specific errors rather than normalized into something that computes a wrong deadline quietly. Branch on `error.code`; message text is for humans.

### Windows that contain a transition

A calendar can legitimately have a window across 02:00, for example a night operations desk open 00:00 to 08:00. On the spring-forward date that window physically holds 7 real hours, and on the fall-back date 9. This library counts business time as real elapsed time between the resolved boundary instants, so an 8 hour SLA opened at the start of the short window correctly spills its final hour into the next day. That is the defensible semantics: agents work real hours, not wall labels.

## API

```ts
dueAt(openedAt: Date | number, sla: { hours?: number; minutes?: number }, calendar: BusinessCalendar): Date
businessMinutesBetween(start: Date | number, end: Date | number, calendar: BusinessCalendar): number
```

```ts
interface BusinessCalendar {
  timeZone: string;                              // IANA zone, e.g. "America/New_York"
  hours: Partial<Record<Weekday, DayHours>>;     // omit a weekday to mark it closed
  holidays?: readonly string[];                  // "YYYY-MM-DD" civil dates in timeZone
}
type Weekday = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun';
interface DayHours { start: string; end: string } // "HH:MM"; end may be "24:00"
```

All failures throw `SlaHoursError` with a stable `code`:
`INVALID_TIMEZONE`, `INVALID_HOURS`, `INVALID_HOLIDAY`, `INVALID_DURATION`, `INVALID_INSTANT`, `INVALID_RANGE`, `NONEXISTENT_BOUNDARY`, `AMBIGUOUS_BOUNDARY`, `NO_BUSINESS_TIME`.

## Known limitations

- **One window per weekday.** Lunch breaks and split shifts cannot be expressed. Model a split day as the longer segment, or track the segments as two calendars.
- **Windows cannot cross midnight.** An overnight shift (22:00 to 06:00) must be split at midnight across two weekdays. This keeps "one civil date, one window", which the holiday and DST handling rely on.
- **Holidays are explicit dates, not recurring rules.** "Last Monday of May" must be expanded to concrete dates by the caller. Recurrence rules are a policy layer this module deliberately does not own.
- **Timezone data is the runtime's ICU.** Results reflect the tzdata compiled into your Node build. For dates governed by rules that changed recently, an old Node can disagree with current tzdata; that is a property of every `Intl`-based library.
- **Durations above 1,000,000 business minutes are refused** as almost-certain unit mistakes, and a calendar that stays closed for 366 consecutive days throws rather than walking forever.
- **Half-open semantics.** A window is `[start, end)` for accrual purposes; a due instant can land exactly on `end`. A ticket opened exactly at `end` accrues nothing until the next window.

## Test

```bash
npm install
npm test   # 74 tests: both 2026 US transitions, Lord Howe 30-minute shift, gap and ambiguous boundaries, the naive implementation failing visibly
```

## License

MIT
