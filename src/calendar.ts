import { SlaHoursError } from './errors.js';
import { assertTimeZone, civilDateKey, nextCivilDay, resolveWall, weekdayIndex } from './tz.js';

/** One working interval on a weekday, in wall-clock "HH:MM". `end` may be "24:00" for end of day. */
export interface DayHours {
  start: string;
  end: string;
}

export type Weekday = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun';

/**
 * A tenant's business calendar. Hours are wall-clock times in `timeZone`;
 * weekdays absent from `hours` are closed. Holidays are civil dates in
 * `timeZone` on which the business is closed regardless of weekday.
 */
export interface BusinessCalendar {
  timeZone: string;
  hours: Partial<Record<Weekday, DayHours>>;
  holidays?: readonly string[];
}

const WEEKDAY_KEYS: readonly Weekday[] = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

// Strict two-digit HH:MM. Leniency here ("9:00") would be harmless for
// parsing but turns typos like "9:0" into guesses, so the format is exact.
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Calendar after validation: minutes-from-midnight per weekday, holiday set. */
export interface ResolvedCalendar {
  timeZone: string;
  /** Index 0 = Monday through 6 = Sunday; null means closed that weekday. */
  week: ReadonlyArray<{ startMinute: number; endMinute: number } | null>;
  holidaySet: ReadonlySet<string>;
}

function parseTime(value: string, field: string, weekday: string): number {
  if (value === '24:00') {
    if (field === 'end') return 24 * 60;
    throw new SlaHoursError(
      'INVALID_HOURS',
      `The ${field} time for ${weekday} is "24:00", which only makes sense as an end of day marker. ` +
        'A window cannot begin at the instant the day is over. Use "00:00" if the window starts at midnight.'
    );
  }
  if (!TIME_RE.test(value)) {
    throw new SlaHoursError(
      'INVALID_HOURS',
      `The ${field} time for ${weekday} is "${value}", which is not a two-digit 24-hour "HH:MM" wall-clock time. ` +
        'The format is strict because a lenient parser would turn typos into silently wrong deadlines. ' +
        'Write "09:00" rather than "9:00", and use "24:00" only as an end time meaning end of day.'
    );
  }
  const hour = Number(value.slice(0, 2));
  const minute = Number(value.slice(3, 5));
  return hour * 60 + minute;
}

/**
 * Validate the whole calendar up front and convert it to an internal shape.
 * Everything that can be rejected without knowing a date is rejected here,
 * so the walking code can only fail on genuinely date-dependent problems
 * (DST boundary conflicts, calendars that never open).
 */
export function resolveCalendar(calendar: BusinessCalendar): ResolvedCalendar {
  if (typeof calendar !== 'object' || calendar === null) {
    throw new SlaHoursError(
      'INVALID_HOURS',
      'The calendar argument must be an object with timeZone, hours, and optionally holidays. ' +
        'Received a non-object, so there is no timezone or schedule to compute against.'
    );
  }
  assertTimeZone(calendar.timeZone);

  const hours = calendar.hours;
  if (typeof hours !== 'object' || hours === null) {
    throw new SlaHoursError(
      'INVALID_HOURS',
      'The calendar hours must be an object mapping weekday keys (mon, tue, wed, thu, fri, sat, sun) to { start, end } wall times. ' +
        'Without it there is no definition of a business hour and every SLA would be unanswerable.'
    );
  }
  for (const key of Object.keys(hours)) {
    if (!WEEKDAY_KEYS.includes(key as Weekday)) {
      throw new SlaHoursError(
        'INVALID_HOURS',
        `The hours object has a key "${key}", which is not one of the weekday keys mon, tue, wed, thu, fri, sat, sun. ` +
          'Unknown keys are refused rather than ignored because a misspelled weekday (for example "monday") would otherwise ' +
          'silently make that day a non-working day and stretch every deadline that crosses it.'
      );
    }
  }

  const week: Array<{ startMinute: number; endMinute: number } | null> = [];
  let openDays = 0;
  for (const key of WEEKDAY_KEYS) {
    const dayHours = hours[key];
    if (dayHours === undefined) {
      week.push(null);
      continue;
    }
    if (typeof dayHours !== 'object' || dayHours === null || typeof dayHours.start !== 'string' || typeof dayHours.end !== 'string') {
      throw new SlaHoursError(
        'INVALID_HOURS',
        `The hours for ${key} must be an object of the form { start: "09:00", end: "17:00" }. ` +
          'Omit the weekday entirely if the business is closed that day.'
      );
    }
    const startMinute = parseTime(dayHours.start, 'start', key);
    const endMinute = parseTime(dayHours.end, 'end', key);
    if (startMinute >= endMinute) {
      throw new SlaHoursError(
        'INVALID_HOURS',
        `The hours for ${key} run from "${dayHours.start}" to "${dayHours.end}", which is not a forward interval within one day. ` +
          'Windows that cross midnight (overnight shifts) are not supported because a single civil date would no longer identify ' +
          'one window, which is the invariant the holiday and DST handling depend on. Split an overnight shift at midnight across two weekdays.'
      );
    }
    week.push({ startMinute, endMinute });
    openDays += 1;
  }
  if (openDays === 0) {
    throw new SlaHoursError(
      'INVALID_HOURS',
      'The calendar has no weekday with business hours, so no SLA can ever come due. ' +
        'This is refused at validation time instead of producing a deadline infinitely far in the future. ' +
        'Add at least one weekday to hours.'
    );
  }

  const holidaySet = new Set<string>();
  const holidays = calendar.holidays ?? [];
  if (!Array.isArray(holidays)) {
    throw new SlaHoursError(
      'INVALID_HOLIDAY',
      'The holidays field must be an array of "YYYY-MM-DD" civil date strings in the calendar timezone. ' +
        'Received a non-array value, which cannot be interpreted as a list of closed dates.'
    );
  }
  for (const holiday of holidays) {
    if (typeof holiday !== 'string' || !DATE_RE.test(holiday)) {
      throw new SlaHoursError(
        'INVALID_HOLIDAY',
        `The holiday "${String(holiday)}" is not a "YYYY-MM-DD" date string. ` +
          'Holidays are civil dates on the tenant wall clock, not instants, so they must be written as zero-padded dates like "2026-12-25".'
      );
    }
    const year = Number(holiday.slice(0, 4));
    const month = Number(holiday.slice(5, 7));
    const day = Number(holiday.slice(8, 10));
    const roundTrip = new Date(Date.UTC(year, month - 1, day));
    if (roundTrip.getUTCFullYear() !== year || roundTrip.getUTCMonth() + 1 !== month || roundTrip.getUTCDate() !== day) {
      throw new SlaHoursError(
        'INVALID_HOLIDAY',
        `The holiday "${holiday}" is not a real calendar date. ` +
          'Impossible dates are refused rather than normalized because Date arithmetic would silently roll them into the next month ' +
          'and the business would be closed on a day nobody chose.'
      );
    }
    holidaySet.add(holiday);
  }

  return { timeZone: calendar.timeZone, week, holidaySet };
}

export interface EpochWindow {
  startMs: number;
  endMs: number;
}

/**
 * The business window for one civil date, as epoch instants, or null when
 * the calendar is closed that day.
 *
 * This function is the entire defense against the epoch-offset bug. Each
 * day's boundaries are resolved from that day's own wall-clock times
 * against the zone rules in force ON that day. Nothing here reuses an
 * offset, a window, or a delta computed for any other day, so a DST
 * transition between two days simply cannot leak from one window into the
 * next. The cost is a few extra Intl lookups per day; the alternative is
 * every ticket in a transition week coming due an hour late or early while
 * still looking like a plausible business-hour timestamp.
 *
 * When a boundary's wall time was deleted or repeated by a transition
 * there are zero or two instants it could mean. Both cases are refused:
 * silently picking one would move a real deadline by up to an hour with no
 * trace in the output.
 */
export function windowForDay(cal: ResolvedCalendar, year: number, month: number, day: number): EpochWindow | null {
  const slot = cal.week[weekdayIndex(year, month, day)];
  if (slot === null || slot === undefined) return null;
  if (cal.holidaySet.has(civilDateKey(year, month, day))) return null;

  const startMs = resolveBoundary(cal, year, month, day, slot.startMinute, 'start');
  const endMs = resolveBoundary(cal, year, month, day, slot.endMinute, 'end');
  return { startMs, endMs };
}

function resolveBoundary(
  cal: ResolvedCalendar,
  year: number,
  month: number,
  day: number,
  minuteOfDay: number,
  which: 'start' | 'end'
): number {
  let y = year;
  let m = month;
  let d = day;
  let minutes = minuteOfDay;
  if (minutes === 24 * 60) {
    // "24:00" is by definition the same instant as the next day's "00:00",
    // and only the latter is resolvable through the zone rules.
    ({ year: y, month: m, day: d } = nextCivilDay(year, month, day));
    minutes = 0;
  }
  const hh = Math.floor(minutes / 60);
  const mm = minutes % 60;
  const resolution = resolveWall(y, m, d, hh, mm, cal.timeZone);
  const wallLabel = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
  if (resolution.kind === 'gap') {
    throw new SlaHoursError(
      'NONEXISTENT_BOUNDARY',
      `The ${which} of the business window on ${civilDateKey(y, m, d)} falls at ${wallLabel} in ${cal.timeZone}, ` +
        'a wall-clock time that does not exist on that date because a spring-forward transition skipped it. ' +
        'Any instant chosen in its place would be a guess that shifts the deadline, so this module refuses to choose. ' +
        'Either declare that date a holiday or move the window boundary outside the skipped interval.'
    );
  }
  if (resolution.kind === 'ambiguous') {
    throw new SlaHoursError(
      'AMBIGUOUS_BOUNDARY',
      `The ${which} of the business window on ${civilDateKey(y, m, d)} falls at ${wallLabel} in ${cal.timeZone}, ` +
        'a wall-clock time that occurs twice on that date because a fall-back transition repeats it. ' +
        'The two readings are a full clock-change apart and picking either would silently move the deadline, so this module refuses to pick. ' +
        'Either declare that date a holiday or move the window boundary outside the repeated interval.'
    );
  }
  return resolution.epochMs;
}
