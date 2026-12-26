import { describe, expect, it } from 'vitest';
import {
  computeNextRunAt,
  previewUpcomingRuns,
} from '../../src/server/scheduler/schedule-math.js';

describe('schedule-math (N-hour + anchor time + timezone/DST)', () => {
  it('aligns every 6 hours anchored at 02:00 UTC -> 02:00, 08:00, 14:00, 20:00', () => {
    const now = new Date('2026-06-15T03:15:00.000Z');
    const runs = previewUpcomingRuns(
      { intervalHours: 6, anchorTime: '02:00', timezone: 'UTC', now },
      4,
    );
    expect(runs.map((d) => d.toISOString())).toEqual([
      '2026-06-15T08:00:00.000Z',
      '2026-06-15T14:00:00.000Z',
      '2026-06-15T20:00:00.000Z',
      '2026-06-16T02:00:00.000Z',
    ]);
  });

  it('respects positive offset timezones (Asia/Bangkok UTC+7)', () => {
    // 2026-06-15 01:30 Bangkok == 2026-06-14 18:30 UTC
    const now = new Date('2026-06-14T18:30:00.000Z');
    const next = computeNextRunAt({
      intervalHours: 24,
      anchorTime: '02:00',
      timezone: 'Asia/Bangkok',
      now,
    });
    // 2026-06-15 02:00 Bangkok == 2026-06-14 19:00 UTC
    expect(next.toISOString()).toBe('2026-06-14T19:00:00.000Z');
  });

  it('handles DST spring-forward in America/New_York without going backwards', () => {
    // US spring forward 2026: Sunday March 8 at 02:00 EST -> 03:00 EDT
    const now = new Date('2026-03-08T06:30:00.000Z'); // 01:30 EST
    const runs = previewUpcomingRuns(
      { intervalHours: 6, anchorTime: '02:00', timezone: 'America/New_York', now },
      3,
    );
    expect(runs[0].getTime()).toBeGreaterThan(now.getTime());
    expect(runs[1].getTime()).toBeGreaterThan(runs[0].getTime());
    expect(runs[2].getTime()).toBeGreaterThan(runs[1].getTime());
    // 08:00 EDT = 12:00 UTC, 14:00 EDT = 18:00 UTC
    expect(runs.some((r) => r.toISOString() === '2026-03-08T12:00:00.000Z')).toBe(true);
    expect(runs.some((r) => r.toISOString() === '2026-03-08T18:00:00.000Z')).toBe(true);
  });

  it('handles DST fall-back in America/New_York with monotonic forward runs', () => {
    // US fall back 2026: Sunday November 1 at 02:00 EDT -> 01:00 EST
    const now = new Date('2026-11-01T05:30:00.000Z'); // 01:30 EDT
    const runs = previewUpcomingRuns(
      { intervalHours: 6, anchorTime: '02:00', timezone: 'America/New_York', now },
      3,
    );
    expect(runs[0].toISOString()).toBe('2026-11-01T07:00:00.000Z'); // 02:00 EST
    expect(runs[1].toISOString()).toBe('2026-11-01T13:00:00.000Z'); // 08:00 EST
    expect(runs[2].toISOString()).toBe('2026-11-01T19:00:00.000Z'); // 14:00 EST
  });

  it('handles non-divisor intervals like every 5 hours', () => {
    const now = new Date('2026-06-15T06:00:00.000Z');
    const next = computeNextRunAt({
      intervalHours: 5,
      anchorTime: '02:00',
      timezone: 'UTC',
      now,
    });
    expect(next.toISOString()).toBe('2026-06-15T07:00:00.000Z');
  });

  it('rejects invalid anchorTime or intervalHours', () => {
    expect(() =>
      computeNextRunAt({ intervalHours: 0, anchorTime: '02:00', timezone: 'UTC' }),
    ).toThrow();
    expect(() =>
      computeNextRunAt({ intervalHours: 6, anchorTime: '25:99', timezone: 'UTC' }),
    ).toThrow();
  });
});
