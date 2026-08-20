import { SlaHoursError } from './errors.js';
import { resolveCalendar, windowForDay, type BusinessCalendar } from './calendar.js';
import { civilDateKey, nextCivilDay, wallClockAt } from './tz.js';

/**
 * An SLA duration in business time. Provide hours, minutes, or both; they
 * are summed. At least one field must be present so that an accidentally
 * empty object does not read as a zero-length SLA.
 */
export interface SlaDuration {
  hours?: number;
  minutes?: number;
}

const MINUTE_MS = 60_000;

// A calendar that never opens must fail loudly, not loop forever. Holidays
// are explicit dates rather than recurring rules, so a full year of
// consecutive closed days means every configured weekday in that span was
// individually declared a holiday; at that point the configuration is
// asserting there is no business time and the module says so.
const MAX_CONSECUTIVE_CLOSED_DAYS = 366;

// Above this the duration is almost certainly a unit mistake (milliseconds
// or seconds passed where minutes were meant). 1,000,000 business minutes
// is more than eight years of 40-hour weeks, far past any real SLA.
const MAX_DURATION_MINUTES = 1_000_000;

function toEpochMs(value: Date | number, name: string): number {
  if (value instanceof Date) {
    const ms = value.getTime();
    if (!Number.isFinite(ms)) {
      throw new SlaHoursError(
        'INVALID_INSTANT',
        `The ${name} argument is an invalid Date (its time value is NaN). ` +
          'This usually means an unparseable string was passed to the Date constructor upstream. ' +
          'Fix the source of the Date rather than letting NaN propagate into deadline math.'
      );
    }
    return ms;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  throw new SlaHoursError(
    'INVALID_INSTANT',
    `The ${name} argument must be a Date or a finite epoch-milliseconds number, but received ${typeof value}. ` +
      'Strings are refused deliberately: an ISO string without an offset ("2026-03-06T16:00") names a wall time, not an instant, ' +
      'and guessing its zone is exactly the ambiguity this library exists to avoid. Parse strings to a Date yourself, with an explicit offset.'
  );
}

function toDurationMs(sla: SlaDuration): number {
  if (typeof sla !== 'object' || sla === null || (sla.hours === undefined && sla.minutes === undefined)) {
    throw new SlaHoursError(
      'INVALID_DURATION',
      'The SLA duration must be an object with at least one of hours or minutes, for example { hours: 4 } or { hours: 1, minutes: 30 }. ' +
        'An empty object is refused rather than treated as zero because it almost always means the duration was lost upstream.'
    );
  }
  const hours = sla.hours ?? 0;
  const minutes = sla.minutes ?? 0;
  if (typeof hours !== 'number' || typeof minutes !== 'number' || !Number.isFinite(hours) || !Number.isFinite(minutes)) {
    throw new SlaHoursError(
      'INVALID_DURATION',
      'The SLA duration fields hours and minutes must be finite numbers. ' +
        'A NaN or Infinity here would make every window comparison false and the walk would never terminate, so it is rejected up front.'
    );
  }
  if (hours < 0 || minutes < 0) {
    throw new SlaHoursError(
      'INVALID_DURATION',
      'The SLA duration must not be negative. A deadline before the ticket opened has no meaning; ' +
        'if you want elapsed business time between two instants, use businessMinutesBetween instead.'
    );
  }
  const totalMinutes = hours * 60 + minutes;
  if (totalMinutes > MAX_DURATION_MINUTES) {
    throw new SlaHoursError(
      'INVALID_DURATION',
      `The SLA duration works out to ${totalMinutes} business minutes, which exceeds the ${MAX_DURATION_MINUTES} minute ceiling. ` +
        'Durations this large are almost always a unit mistake, such as milliseconds passed where minutes were meant, ' +
        'so the module refuses them instead of walking years of calendar to a deadline nobody intended.'
    );
  }
  return totalMinutes * MINUTE_MS;
}

/**
 * The instant an SLA opened at `openedAt` comes due, after `sla` of
 * business time on `calendar` has elapsed.
 *
 * The walk advances by civil date, not by epoch arithmetic: each day's
 * window is freshly resolved from that day's wall-clock boundaries, so a
 * DST transition between the opening day and the due day changes nothing
 * except the real length of the days in between, which is exactly what a
 * wall-clock business calendar means. Business time consumed inside a
 * window is real elapsed time; on a day whose window physically contains a
 * transition, the window contributes the real number of seconds between
 * its boundary instants, not the naive wall difference.
 *
 * A zero-length duration returns the first instant that counts as business
 * time at or after openedAt: openedAt itself inside a window, otherwise
 * the next window's start.
 */
export function dueAt(openedAt: Date | number, sla: SlaDuration, calendar: BusinessCalendar): Date {
  const cal = resolveCalendar(calendar);
  const openedMs = toEpochMs(openedAt, 'openedAt');
  let remainingMs = toDurationMs(sla);

  let { year, month, day } = wallClockAt(openedMs, cal.timeZone);
  let consecutiveClosed = 0;
  for (;;) {
    const window = windowForDay(cal, year, month, day);
    if (window === null) {
      consecutiveClosed += 1;
      if (consecutiveClosed > MAX_CONSECUTIVE_CLOSED_DAYS) {
        throw new SlaHoursError(
          'NO_BUSINESS_TIME',
          `No business window opened in the ${MAX_CONSECUTIVE_CLOSED_DAYS} consecutive days after ${civilDateKey(year, month, day)}, ` +
            'so the SLA can never accrue and would otherwise loop forever. ' +
            'Every configured weekday in that span is covered by a holiday. Check the holidays list for a generated range that closed the business permanently.'
        );
      }
    } else {
      consecutiveClosed = 0;
      // Clamp the window to time at or after opening. On the opening day
      // the ticket may arrive mid-window or after close; on every later
      // day the window necessarily starts after openedMs, because a
      // window never crosses midnight and later civil days begin later.
      const effectiveStart = Math.max(openedMs, window.startMs);
      if (effectiveStart < window.endMs) {
        const available = window.endMs - effectiveStart;
        if (remainingMs <= available) {
          return new Date(effectiveStart + remainingMs);
        }
        remainingMs -= available;
      }
    }
    ({ year, month, day } = nextCivilDay(year, month, day));
  }
}

/**
 * Business minutes on `calendar` elapsed between two instants. This is the
 * inverse view of dueAt: for any opened instant and duration,
 * businessMinutesBetween(opened, dueAt(opened, d, cal), cal) equals d.
 * The result has millisecond precision and may be fractional.
 */
export function businessMinutesBetween(start: Date | number, end: Date | number, calendar: BusinessCalendar): number {
  const cal = resolveCalendar(calendar);
  const startMs = toEpochMs(start, 'start');
  const endMs = toEpochMs(end, 'end');
  if (endMs < startMs) {
    throw new SlaHoursError(
      'INVALID_RANGE',
      'The end instant is earlier than the start instant. Reversed ranges are refused rather than returning zero or a negative count ' +
        'because they nearly always mean the two arguments were swapped, and a silent zero would hide that bug in whatever consumes the metric.'
    );
  }

  const endWall = wallClockAt(endMs, cal.timeZone);
  // Comparable day number: later civil dates always compare greater.
  const endDayOrdinal = endWall.year * 10_000 + endWall.month * 100 + endWall.day;

  let { year, month, day } = wallClockAt(startMs, cal.timeZone);
  let accumulatedMs = 0;
  // Iterating from start's civil day through end's civil day covers every
  // window that can overlap [start, end]: windows never cross midnight, so
  // a window on an earlier day ends by that day's 24:00, which is at or
  // before the start day's 00:00, and a window on a later day starts at or
  // after the end day's 24:00.
  while (year * 10_000 + month * 100 + day <= endDayOrdinal) {
    const window = windowForDay(cal, year, month, day);
    if (window !== null) {
      const overlapStart = Math.max(startMs, window.startMs);
      const overlapEnd = Math.min(endMs, window.endMs);
      if (overlapEnd > overlapStart) accumulatedMs += overlapEnd - overlapStart;
    }
    ({ year, month, day } = nextCivilDay(year, month, day));
  }
  return accumulatedMs / MINUTE_MS;
}
