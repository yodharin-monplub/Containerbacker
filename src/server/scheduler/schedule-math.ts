export interface ScheduleParams {
  intervalHours: number;
  anchorTime: string; // HH:MM (24-hour)
  timezone: string; // IANA timezone, e.g. 'UTC', 'America/New_York', 'Asia/Bangkok'
  now?: Date;
}

interface LocalDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = formatters.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(timezone, fmt);
  }
  return fmt;
}

function getLocalParts(utcDate: Date, timezone: string): LocalDateParts {
  const parts = getFormatter(timezone).formatToParts(utcDate);
  const map: Record<string, number> = {};
  for (const p of parts) {
    if (p.type !== 'literal') {
      map[p.type] = Number(p.value);
    }
  }
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour: map.hour === 24 ? 0 : map.hour,
    minute: map.minute,
    second: map.second,
  };
}

function getTimezoneOffsetMs(utcMs: number, timezone: string): number {
  const local = getLocalParts(new Date(utcMs), timezone);
  const asUtc = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/**
 * Converts a wall-clock local date/time in an IANA timezone to a UTC Date.
 * Uses two-pass offset refinement so DST boundaries are resolved accurately.
 */
export function zonedLocalToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timezone: string,
): Date {
  const naiveUtcMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const offset1 = getTimezoneOffsetMs(naiveUtcMs, timezone);
  const candidate1 = naiveUtcMs - offset1;
  const offset2 = getTimezoneOffsetMs(candidate1, timezone);
  const candidate2 = naiveUtcMs - offset2;
  return new Date(candidate2);
}

export function parseAnchorTime(anchorTime: string): { hour: number; minute: number } {
  const match = anchorTime.trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
  if (!match) {
    throw new Error(`Invalid anchorTime "${anchorTime}". Expected HH:MM in 24-hour format.`);
  }
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

function addLocalDays(year: number, month: number, day: number, deltaDays: number): {
  year: number;
  month: number;
  day: number;
} {
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  };
}

/**
 * Computes the next scheduled UTC Date strictly after `now` for an `every N hours`
 * schedule anchored at `HH:MM` in `timezone`.
 *
 * For divisors of 24 (1, 2, 3, 4, 6, 8, 12, 24), aligns wall-clock times directly
 * (e.g., every 6h anchored at 02:00 -> 02:00, 08:00, 14:00, 20:00 in local time,
 * staying aligned through DST transitions).
 * For non-divisors (e.g., 5h, 7h, 36h, 48h), steps by exact `intervalHours` from
 * the anchor time on the local day.
 */
export function computeNextRunAt(params: ScheduleParams): Date {
  const intervalHours = Math.floor(params.intervalHours);
  if (!Number.isFinite(intervalHours) || intervalHours < 1 || intervalHours > 720) {
    throw new Error(`intervalHours must be an integer between 1 and 720 (got ${params.intervalHours}).`);
  }
  const { hour: anchorH, minute: anchorM } = parseAnchorTime(params.anchorTime);
  const timezone = params.timezone || 'UTC';
  // Validate timezone eagerly
  getFormatter(timezone);

  const now = params.now ?? new Date();
  const nowMs = now.getTime();
  const localNow = getLocalParts(now, timezone);

  if (24 % intervalHours === 0) {
    const slotsPerDay = 24 / intervalHours;
    const baseHour = anchorH % intervalHours;
    const candidates: number[] = [];

    for (let dayOffset = -1; dayOffset <= 2; dayOffset++) {
      const day = addLocalDays(localNow.year, localNow.month, localNow.day, dayOffset);
      for (let i = 0; i < slotsPerDay; i++) {
        const slotHour = baseHour + i * intervalHours;
        const utc = zonedLocalToUtc(day.year, day.month, day.day, slotHour, anchorM, timezone);
        candidates.push(utc.getTime());
      }
    }

    candidates.sort((a, b) => a - b);
    const nextMs = candidates.find((t) => t > nowMs);
    if (nextMs !== undefined) {
      return new Date(nextMs);
    }
  }

  // Non-divisor of 24 (e.g., 5h, 7h, 10h, 36h, 48h)
  const intervalMs = intervalHours * 3600_000;
  let anchorUtcMs = zonedLocalToUtc(
    localNow.year,
    localNow.month,
    localNow.day,
    anchorH,
    anchorM,
    timezone,
  ).getTime();

  while (anchorUtcMs > nowMs) {
    anchorUtcMs -= intervalMs;
  }
  while (anchorUtcMs <= nowMs) {
    anchorUtcMs += intervalMs;
  }
  return new Date(anchorUtcMs);
}

export function previewUpcomingRuns(params: ScheduleParams, count = 4): Date[] {
  const results: Date[] = [];
  let cursor = params.now ?? new Date();
  for (let i = 0; i < count; i++) {
    const next = computeNextRunAt({ ...params, now: cursor });
    results.push(next);
    cursor = new Date(next.getTime() + 1000);
  }
  return results;
}

export interface PrunableSnapshot {
  id: number;
  containerName: string;
  status: string;
  createdAt: string;
}

export interface RetentionPolicy {
  retentionHours: number;
  minBackupsToKeep: number;
  now?: Date;
}

/**
 * Selects expired snapshots to prune per container while guaranteeing at least
 * `minBackupsToKeep` valid (`status === 'success'`) backups remain per container.
 */
export function selectSnapshotsToPrune<T extends PrunableSnapshot>(
  snapshots: T[],
  policy: RetentionPolicy,
): T[] {
  const nowMs = (policy.now ?? new Date()).getTime();
  const retentionMs = Math.max(policy.retentionHours, 1) * 3600_000;
  const cutoffMs = nowMs - retentionMs;
  const minKeep = Math.max(Math.floor(policy.minBackupsToKeep), 0);

  const byContainer = new Map<string, T[]>();
  for (const snap of snapshots) {
    if (snap.status === 'pruned' || snap.status === 'running') continue;
    const list = byContainer.get(snap.containerName) ?? [];
    list.push(snap);
    byContainer.set(snap.containerName, list);
  }

  const toPrune: T[] = [];
  for (const [, list] of byContainer) {
    // Sort newest first
    const sorted = [...list].sort(
      (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt),
    );

    // Protect the newest `minKeep` valid snapshots (`status === 'success'`),
    // falling back to protecting `partial` only if fewer than `minKeep` `success` exist
    const protectedIds = new Set<number>();
    const valid = sorted.filter((s) => s.status === 'success');
    for (const s of valid.slice(0, minKeep)) {
      protectedIds.add(s.id);
    }
    if (protectedIds.size < minKeep) {
      const partials = sorted.filter((s) => s.status === 'partial' && !protectedIds.has(s.id));
      for (const s of partials.slice(0, minKeep - protectedIds.size)) {
        protectedIds.add(s.id);
      }
    }

    for (const s of sorted) {
      if (protectedIds.has(s.id)) continue;
      const createdMs = Date.parse(s.createdAt);
      if (Number.isFinite(createdMs) && createdMs < cutoffMs) {
        toPrune.push(s);
      }
    }
  }

  return toPrune;
}
