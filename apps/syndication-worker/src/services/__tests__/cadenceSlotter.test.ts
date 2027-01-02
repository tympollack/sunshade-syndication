import { describe, expect, it } from 'vitest';
import {
  computeNextCadenceSlot,
  isHourInQuietHours,
} from '../cadenceSlotter.js';

describe('cadenceSlotter service', () => {
  it('excludes both overnight and daytime quiet hour windows accurately', () => {
    expect(isHourInQuietHours(23, { startHour: 22, endHour: 7 })).toBe(true);
    expect(isHourInQuietHours(6, { startHour: 22, endHour: 7 })).toBe(true);
    expect(isHourInQuietHours(7, { startHour: 22, endHour: 7 })).toBe(false);
    expect(isHourInQuietHours(13, { startHour: 12, endHour: 14 })).toBe(true);
    expect(isHourInQuietHours(14, { startHour: 12, endHour: 14 })).toBe(false);
    expect(isHourInQuietHours(12, null)).toBe(false);
    expect(isHourInQuietHours(12, { startHour: 12, endHour: 12 })).toBe(false);
  });

  it('skips booked slots, enforces spacing, and jumps past weekend into next business day', () => {
    const slot = computeNextCadenceSlot({
      now: '2026-01-09T14:00:00.000Z', // Fri 09:00 EST
      existingScheduledTimestamps: [
        '2026-01-09T17:00:00.000Z', // 12:00 EST -> blocks 13:00 EST
        '2026-01-09T21:00:00.000Z', // 16:00 EST -> blocks 17:00 EST
        '2026-01-12T14:00:00.000Z', // Mon 09:00 EST booked
      ],
      tenantConfig: {
        timezone: 'America/New_York',
        preferredDays: [1, 2, 3, 4, 5],
        preferredHours: [9, 13, 17],
        minSpacingHours: 4,
      },
    });
    expect(slot).toBe('2026-01-12T18:00:00.000Z'); // Mon 13:00 EST
  });

  it('handles DST spring-forward and fall-back transitions without drifting', () => {
    // Spring-forward: 2026-03-08 02:00 AM America/New_York does not exist
    const spring = computeNextCadenceSlot({
      now: '2026-03-08T05:30:00.000Z', // 00:30 EST
      tenantConfig: {
        timezone: 'America/New_York',
        preferredDays: [0],
        preferredHours: [2, 9],
        quietHours: null,
      },
    });
    expect(spring).toBe('2026-03-08T13:00:00.000Z'); // 09:00 EDT

    // Fall-back: 2026-11-01 09:00 AM America/New_York is EST (-05:00) = 14:00Z
    const fall = computeNextCadenceSlot({
      now: '2026-11-01T07:00:00.000Z',
      tenantConfig: {
        timezone: 'America/New_York',
        preferredDays: [0],
        preferredHours: [9],
        quietHours: null,
      },
    });
    expect(fall).toBe('2026-11-01T14:00:00.000Z');
  });

  it('throws clear errors for invalid now, empty preferredDays, or all-quiet preferredHours', () => {
    expect(() => computeNextCadenceSlot({ now: 'invalid-date' })).toThrow(RangeError);
    expect(() =>
      computeNextCadenceSlot({
        now: '2026-01-05T14:00:00.000Z',
        tenantConfig: { preferredDays: [] },
      }),
    ).toThrow('preferredDay');
    expect(() =>
      computeNextCadenceSlot({
        now: '2026-01-05T14:00:00.000Z',
        tenantConfig: {
          preferredHours: [1, 2, 3],
          quietHours: { startHour: 0, endHour: 6 },
        },
      }),
    ).toThrow('quietHours');
  });
});
