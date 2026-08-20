import { SlaHoursError } from './errors.js';

/**
 * Timezone plumbing built on Intl.DateTimeFormat, the only IANA timezone
 * database Node ships. Everything here exists to support one discipline:
 * a wall-clock time in a zone is only ever converted to an epoch instant
 * by resolving THAT wall-clock time against the zone's rules. No code in
 * this module ever derives a future instant by adding an offset captured
 * at a different instant, because the offset in effect on Friday is not
 * a fact about Monday. That epoch-offset shortcut is exactly the bug
 * this library exists to prevent: it silently moves every deadline in a
 * DST transition week by the size of the clock jump.
 */

export interface WallClock {
  year: number;
  month: number; // 1 to 12
  day: number; // 1 to 31
  hour: number; // 0 to 23
  minute: number;
  second: number;
}

export type WallResolution =
  | { kind: 'unique'; epochMs: number }
  | { kind: 'ambiguous'; earlierMs: number; laterMs: number }
  | { kind: 'gap' };

const DAY_MS = 86_400_000;

// Formatters are cached per zone because constructing Intl.DateTimeFormat
// loads locale and tzdata state and is orders of magnitude slower than
// formatting. Walking a long SLA resolves thousands of wall times and would
// otherwise spend nearly all its time in the constructor.
const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  const cached = formatterCache.get(timeZone);
  if (cached) return cached;
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      // h23 rather than hour12:false because some ICU versions render
      // midnight as "24" under hour12:false, which would corrupt the
      // wall clock by a full day at exactly the instants we care about.
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    throw new SlaHoursError(
      'INVALID_TIMEZONE',
      `The timezone "${timeZone}" is not recognized by this runtime's IANA timezone database. ` +
        'SLA math is only meaningful against a real zone with DST rules, so this module refuses to fall back to UTC or to a fixed offset. ' +
        'Pass an IANA zone name such as "America/New_York" or "Europe/Berlin".'
    );
  }
  formatterCache.set(timeZone, formatter);
  return formatter;
}

/** Validate a zone name eagerly so config errors surface at call boundaries, not mid-walk. */
export function assertTimeZone(timeZone: unknown): asserts timeZone is string {
  if (typeof timeZone !== 'string' || timeZone.length === 0) {
    throw new SlaHoursError(
      'INVALID_TIMEZONE',
      'The calendar timeZone must be a non-empty IANA zone name string such as "America/New_York". ' +
        'It identifies whose wall clock the business hours are measured on, and there is no safe default to substitute.'
    );
  }
  getFormatter(timeZone);
}

/** The wall-clock reading in `timeZone` at the epoch instant `epochMs`. */
export function wallClockAt(epochMs: number, timeZone: string): WallClock {
  const parts = getFormatter(timeZone).formatToParts(epochMs);
  const wall: WallClock = { year: 0, month: 0, day: 0, hour: 0, minute: 0, second: 0 };
  for (const part of parts) {
    switch (part.type) {
      case 'year':
        wall.year = Number(part.value);
        break;
      case 'month':
        wall.month = Number(part.value);
        break;
      case 'day':
        wall.day = Number(part.value);
        break;
      case 'hour':
        wall.hour = Number(part.value);
        break;
      case 'minute':
        wall.minute = Number(part.value);
        break;
      case 'second':
        wall.second = Number(part.value);
        break;
    }
  }
  return wall;
}

/**
 * The zone's UTC offset at one specific instant, in milliseconds, where
 * positive means the wall clock is ahead of UTC. This value is only valid
 * AT that instant; callers must never carry it across a day boundary.
 */
export function offsetMsAt(epochMs: number, timeZone: string): number {
  const wall = wallClockAt(epochMs, timeZone);
  const wallAsUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
  // Intl reports whole seconds, so compare against the second-aligned epoch
  // or a sub-second input would show up as a bogus fractional offset.
  return wallAsUtc - Math.floor(epochMs / 1000) * 1000;
}

/**
 * Convert a wall-clock time in a zone to the epoch instant(s) it denotes.
 *
 * This is the inverse mapping and it is not a function: a spring-forward
 * transition deletes an hour of wall time (those readings map to nothing)
 * and a fall-back transition repeats one (those readings map to two
 * instants). The return type forces callers to confront both cases instead
 * of silently receiving whichever instant the runtime felt like.
 *
 * Method: treat the wall time as if it were UTC, then probe the zone's
 * offset one day before, at, and one day after that pivot. Real zone
 * offsets never exceed 14 hours, so if a transition affects this wall
 * time the probes bracket it and yield both candidate offsets. Each
 * candidate epoch is then verified by the forward mapping; only candidates
 * that actually read back as the requested wall time survive. Zero
 * survivors means the time was skipped, two means it happened twice.
 */
export function resolveWall(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string
): WallResolution {
  const pivot = Date.UTC(year, month - 1, day, hour, minute, 0);
  const offsets = new Set<number>([
    offsetMsAt(pivot - DAY_MS, timeZone),
    offsetMsAt(pivot, timeZone),
    offsetMsAt(pivot + DAY_MS, timeZone),
  ]);
  const valid: number[] = [];
  for (const offset of offsets) {
    const candidate = pivot - offset;
    if (offsetMsAt(candidate, timeZone) === offset) valid.push(candidate);
  }
  valid.sort((a, b) => a - b);
  const first = valid[0];
  if (first === undefined) return { kind: 'gap' };
  const last = valid[valid.length - 1];
  if (valid.length === 1 || last === undefined || last === first) {
    return { kind: 'unique', epochMs: first };
  }
  return { kind: 'ambiguous', earlierMs: first, laterMs: last };
}

/**
 * Civil-date arithmetic done in pure proleptic Gregorian terms, deliberately
 * without consulting any timezone. Advancing "one day" by adding 24 hours of
 * epoch time is wrong twice a year (a zone's day can be 23 or 25 hours), but
 * advancing the calendar date itself is always exact. Date.UTC is used purely
 * as a calendar, never as a clock.
 */
export function nextCivilDay(year: number, month: number, day: number): { year: number; month: number; day: number } {
  const next = new Date(Date.UTC(year, month - 1, day) + DAY_MS);
  return { year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate() };
}

/** 0 = Monday through 6 = Sunday, from civil date alone. */
export function weekdayIndex(year: number, month: number, day: number): number {
  const daysSinceEpoch = Date.UTC(year, month - 1, day) / DAY_MS;
  // 1970-01-01 was a Thursday, index 3 in a Monday-based week. The double
  // modulo keeps the result non-negative for dates before 1970.
  return ((((daysSinceEpoch + 3) % 7) + 7) % 7);
}

/** Zero-padded "YYYY-MM-DD" for holiday set lookups and error messages. */
export function civilDateKey(year: number, month: number, day: number): string {
  const y = String(year).padStart(4, '0');
  const m = String(month).padStart(2, '0');
  const d = String(day).padStart(2, '0');
  return `${y}-${m}-${d}`;
}
