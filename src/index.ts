/**
 * sla-hours: business hour SLA arithmetic that survives DST transitions.
 *
 * Two entry points:
 *   dueAt(openedAt, sla, calendar)                : when a ticket comes due
 *   businessMinutesBetween(start, end, calendar)  : elapsed business time
 *
 * Both refuse ambiguous input (unknown zones, wall times deleted or
 * repeated by a DST transition, reversed ranges) with an SlaHoursError
 * carrying a stable `code`, rather than guessing and shifting a deadline.
 */
export { dueAt, businessMinutesBetween, type SlaDuration } from './compute.js';
export type { BusinessCalendar, DayHours, Weekday } from './calendar.js';
export { SlaHoursError, type SlaHoursErrorCode } from './errors.js';
