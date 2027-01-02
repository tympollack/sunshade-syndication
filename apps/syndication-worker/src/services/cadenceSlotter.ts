export const DEFAULT_CADENCE_TIMEZONE = 'America/New_York';
export const DEFAULT_PREFERRED_DAYS = [1, 2, 3, 4, 5] as const; // Mon-Fri
export const DEFAULT_PREFERRED_HOURS = [9, 13, 17] as const;
export const DEFAULT_QUIET_HOURS: QuietHoursWindow = { startHour: 22, endHour: 7 };
export const DEFAULT_MIN_SPACING_HOURS = 4;
export const DEFAULT_MAX_LOOKAHEAD_DAYS = 90;

export interface QuietHoursWindow {
  /** Inclusive start hour (0-23) in tenant local timezone. */
  startHour: number;
  /** Exclusive end hour (0-23) in tenant local timezone. Supports overnight windows (e.g. 22 -> 7). */
  endHour: number;
}

export interface CadenceTenantConfig {
  /** IANA timezone identifier (default: 'America/New_York'). */
  timezone?: string;
  /** Preferred days of week (0 = Sunday .. 6 = Saturday). Defaults to Mon-Fri. */
  preferredDays?: ReadonlyArray<number>;
  /** Preferred local posting hours (0-23). Defaults to [9, 13, 17]. */
  preferredHours?: ReadonlyArray<number>;
  /** Quiet hours exclusion window in local timezone. Pass `null` to disable. */
  quietHours?: QuietHoursWindow | null;
  /** Minimum spacing between any two scheduled posts in hours (default: 4). */
  minSpacingHours?: number;
  /** Maximum days ahead to search for a collision-free slot (default: 90). */
  maxLookaheadDays?: number;
}

export interface ComputeNextCadenceSlotInput {
  now: Date | string | number;
  existingScheduledTimestamps?: ReadonlyArray<Date | string | number>;
  tenantConfig?: CadenceTenantConfig;
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function getZonedParts(date: Date, timeZone: string): ZonedParts {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  });

  const parts = formatter.formatToParts(date);
  const lookup = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? '';

  const rawHour = Number(lookup('hour'));
  return {
    year: Number(lookup('year')),
    month: Number(lookup('month')),
    day: Number(lookup('day')),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: Number(lookup('minute')),
    weekday: WEEKDAY_MAP[lookup('weekday')] ?? 0,
  };
}

function getTimezoneOffsetMs(utcMs: number, timeZone: string): number {
  const p = getZonedParts(new Date(utcMs), timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0, 0);
  return asUtc - utcMs;
}

/**
 * Converts a local wall-clock time in `timeZone` to a UTC epoch millisecond timestamp.
 * Returns `null` when the local wall-clock hour does not exist (e.g. DST spring-forward gap).
 */
function zonedWallTimeToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number | null {
  const guessUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const offset1 = getTimezoneOffsetMs(guessUtc, timeZone);
  const candidate1 = guessUtc - offset1;
  const offset2 = getTimezoneOffsetMs(candidate1, timeZone);
  const candidate2 = guessUtc - offset2;

  const verify = getZonedParts(new Date(candidate2), timeZone);
  if (
    verify.year !== year ||
    verify.month !== month ||
    verify.day !== day ||
    verify.hour !== hour ||
    verify.minute !== minute
  ) {
    // Non-existent wall-clock time during a DST spring-forward jump
    return null;
  }

  return candidate2;
}

function toEpochMs(value: Date | string | number): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  return new Date(value).getTime();
}

export function isHourInQuietHours(hour: number, quietHours: QuietHoursWindow | null): boolean {
  if (!quietHours) return false;
  const { startHour, endHour } = quietHours;
  if (startHour === endHour) return false;
  if (startHour < endHour) {
    return hour >= startHour && hour < endHour;
  }
  // Overnight quiet window (e.g. 22:00 -> 07:00)
  return hour >= startHour || hour < endHour;
}

/**
 * Pure deterministic cadence slotting calculator (`rule_auto_cadence_slotting`).
 * Computes the next collision-free ISO-8601 UTC timestamp respecting preferred
 * days/hours, IANA timezone (default `America/New_York`), quiet-hours exclusion,
 * DST transitions, and minimum inter-post spacing (default 4 hours).
 */
export function computeNextCadenceSlot(input: ComputeNextCadenceSlotInput): string {
  const nowMs = toEpochMs(input.now);
  if (Number.isNaN(nowMs)) {
    throw new RangeError('Invalid `now` timestamp passed to computeNextCadenceSlot');
  }

  const config = input.tenantConfig ?? {};
  const timeZone = config.timezone ?? DEFAULT_CADENCE_TIMEZONE;
  const minSpacingHours = config.minSpacingHours ?? DEFAULT_MIN_SPACING_HOURS;
  const minSpacingMs = Math.max(0, minSpacingHours) * 60 * 60 * 1000;
  const maxLookaheadDays = config.maxLookaheadDays ?? DEFAULT_MAX_LOOKAHEAD_DAYS;
  const quietHours = config.quietHours === undefined ? DEFAULT_QUIET_HOURS : config.quietHours;

  const preferredDays = Array.from(
    new Set(
      (config.preferredDays ?? DEFAULT_PREFERRED_DAYS).filter(
        (d) => Number.isInteger(d) && d >= 0 && d <= 6,
      ),
    ),
  );
  if (preferredDays.length === 0) {
    throw new Error('At least one valid preferredDay (0-6) is required for cadence slotting');
  }
  const preferredDaySet = new Set(preferredDays);

  const eligibleHours = Array.from(
    new Set(
      (config.preferredHours ?? DEFAULT_PREFERRED_HOURS).filter(
        (h) => Number.isInteger(h) && h >= 0 && h <= 23 && !isHourInQuietHours(h, quietHours),
      ),
    ),
  ).sort((a, b) => a - b);

  if (eligibleHours.length === 0) {
    throw new Error('No eligible preferredHours remain after quietHours exclusion');
  }

  const existingMs = (input.existingScheduledTimestamps ?? [])
    .map(toEpochMs)
    .filter((ms) => !Number.isNaN(ms));

  const startLocal = getZonedParts(new Date(nowMs), timeZone);

  for (let dayOffset = 0; dayOffset <= maxLookaheadDays; dayOffset++) {
    const calendarCursor = new Date(
      Date.UTC(startLocal.year, startLocal.month - 1, startLocal.day + dayOffset),
    );
    const year = calendarCursor.getUTCFullYear();
    const month = calendarCursor.getUTCMonth() + 1;
    const day = calendarCursor.getUTCDate();
    const dayOfWeek = calendarCursor.getUTCDay();

    if (!preferredDaySet.has(dayOfWeek)) {
      continue;
    }

    for (const hour of eligibleHours) {
      const candidateMs = zonedWallTimeToUtcMs(year, month, day, hour, 0, timeZone);
      if (candidateMs === null || candidateMs <= nowMs) {
        continue;
      }

      const candidateLocal = getZonedParts(new Date(candidateMs), timeZone);
      if (isHourInQuietHours(candidateLocal.hour, quietHours)) {
        continue;
      }

      const collides = existingMs.some((existing) => Math.abs(candidateMs - existing) < minSpacingMs);
      if (!collides) {
        return new Date(candidateMs).toISOString();
      }
    }
  }

  throw new Error(
    `Unable to find a collision-free cadence slot within ${maxLookaheadDays} days for timezone ${timeZone}`,
  );
}
