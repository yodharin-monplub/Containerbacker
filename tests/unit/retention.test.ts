import { describe, expect, it } from 'vitest';
import { selectSnapshotsToPrune } from '../../src/server/scheduler/schedule-math.js';

describe('retention pruning', () => {
  const now = new Date('2026-12-25T12:00:00.000Z');
  const hoursAgo = (h: number) => new Date(now.getTime() - h * 3600_000).toISOString();

  it('prunes snapshots older than retentionHours while preserving active ones', () => {
    const snaps = [
      { id: 1, containerName: 'app', status: 'success', createdAt: hoursAgo(2) },
      { id: 2, containerName: 'app', status: 'success', createdAt: hoursAgo(20) },
      { id: 3, containerName: 'app', status: 'success', createdAt: hoursAgo(30) }, // expired
      { id: 4, containerName: 'app', status: 'success', createdAt: hoursAgo(48) }, // expired
    ];
    const pruned = selectSnapshotsToPrune(snaps, {
      retentionHours: 24,
      minBackupsToKeep: 1,
      now,
    });
    expect(pruned.map((s) => s.id).sort()).toEqual([3, 4]);
  });

  it('never prunes the last minBackupsToKeep valid backups even if expired', () => {
    const snaps = [
      { id: 10, containerName: 'db', status: 'failed', createdAt: hoursAgo(1) },
      { id: 11, containerName: 'db', status: 'success', createdAt: hoursAgo(200) },
      { id: 12, containerName: 'db', status: 'success', createdAt: hoursAgo(250) },
      { id: 13, containerName: 'db', status: 'success', createdAt: hoursAgo(300) },
    ];
    const pruned = selectSnapshotsToPrune(snaps, {
      retentionHours: 168,
      minBackupsToKeep: 2,
      now,
    });
    // Keeps #11 and #12 (2 newest valid backups); keeps non-expired #10 (1h old < 168h); prunes oldest #13
    expect(pruned.map((s) => s.id).sort()).toEqual([13]);
  });

  it('applies retention independently per container', () => {
    const snaps = [
      { id: 1, containerName: 'web', status: 'success', createdAt: hoursAgo(500) },
      { id: 2, containerName: 'api', status: 'success', createdAt: hoursAgo(500) },
    ];
    const pruned = selectSnapshotsToPrune(snaps, {
      retentionHours: 24,
      minBackupsToKeep: 1,
      now,
    });
    expect(pruned).toEqual([]);
  });
});
