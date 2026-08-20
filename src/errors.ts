/** Every failure this module can produce, as a stable machine-readable code. */
export type SlaHoursErrorCode =
  | 'INVALID_TIMEZONE'
  | 'INVALID_HOURS'
  | 'INVALID_HOLIDAY'
  | 'INVALID_DURATION'
  | 'INVALID_INSTANT'
  | 'INVALID_RANGE'
  | 'NONEXISTENT_BOUNDARY'
  | 'AMBIGUOUS_BOUNDARY'
  | 'NO_BUSINESS_TIME';

/**
 * All refusals are thrown as this class so callers can branch on `code`
 * instead of matching message text. Message text is for humans and may be
 * reworded; codes are the contract.
 */
export class SlaHoursError extends Error {
  readonly code: SlaHoursErrorCode;

  constructor(code: SlaHoursErrorCode, message: string) {
    super(message);
    this.name = 'SlaHoursError';
    this.code = code;
  }
}
