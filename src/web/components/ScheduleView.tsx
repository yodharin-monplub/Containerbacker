import { useEffect, useState } from 'react';
import { CalendarClock, Pause, Play, Save, Trash2 } from 'lucide-react';
import { api, formatDateTime, type BackupPolicy, type CloudProviderId } from '../api';

interface ScheduleViewProps {
  policy: BackupPolicy | null;
  onSaved: () => Promise<void>;
  onToast: (type: 'success' | 'error', text: string) => void;
}

const HOUR_PRESETS = [1, 2, 4, 6, 12, 24];
const COMMON_TIMEZONES = [
  'UTC',
  'Asia/Bangkok',
  'Asia/Singapore',
  'Asia/Tokyo',
  'Europe/London',
  'Europe/Berlin',
  'America/New_York',
  'America/Chicago',
  'America/Los_Angeles',
];

export function ScheduleView({ policy, onSaved, onToast }: ScheduleViewProps) {
  const [intervalHours, setIntervalHours] = useState(6);
  const [anchorTime, setAnchorTime] = useState('02:00');
  const [timezone, setTimezone] = useState('UTC');
  const [retentionValue, setRetentionValue] = useState(7);
  const [retentionUnit, setRetentionUnit] = useState<'days' | 'hours'>('days');
  const [minBackupsToKeep, setMinBackupsToKeep] = useState(1);
  const [selectionMode, setSelectionMode] = useState<'all' | 'selected'>('all');
  const [includeStopped, setIncludeStopped] = useState(true);
  const [targets, setTargets] = useState<CloudProviderId[]>(['google_drive', 'onedrive']);
  const [upcomingRuns, setUpcomingRuns] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [pruning, setPruning] = useState(false);

  useEffect(() => {
    if (!policy) return;
    setIntervalHours(policy.intervalHours);
    setAnchorTime(policy.anchorTime);
    setTimezone(policy.timezone);
    if (policy.retentionHours % 24 === 0) {
      setRetentionUnit('days');
      setRetentionValue(policy.retentionHours / 24);
    } else {
      setRetentionUnit('hours');
      setRetentionValue(policy.retentionHours);
    }
    setMinBackupsToKeep(policy.minBackupsToKeep);
    setSelectionMode(policy.selectionMode);
    setIncludeStopped(policy.includeStopped);
    setTargets(policy.targets);
  }, [policy]);

  useEffect(() => {
    const validTime = /^([01]?\d|2[0-3]):[0-5]\d$/.test(anchorTime);
    if (!validTime || intervalHours < 1) return;
    const timer = setTimeout(() => {
      api
        .previewSchedule({ intervalHours, anchorTime, timezone, count: 4 })
        .then((res) => setUpcomingRuns(res.upcomingRuns))
        .catch(() => setUpcomingRuns([]));
    }, 200);
    return () => clearTimeout(timer);
  }, [intervalHours, anchorTime, timezone]);

  const toggleTarget = (provider: CloudProviderId) => {
    setTargets((prev) => {
      if (prev.includes(provider)) {
        if (prev.length === 1) return prev; // Keep at least 1
        return prev.filter((p) => p !== provider);
      }
      return [...prev, provider];
    });
  };

  const handleSave = async () => {
    if (!policy) return;
    setSaving(true);
    try {
      const retentionHours =
        retentionUnit === 'days'
          ? Math.max(1, Math.round(retentionValue)) * 24
          : Math.max(1, Math.round(retentionValue));
      await api.updatePolicy(policy.id, {
        intervalHours: Math.max(1, Math.round(intervalHours)),
        anchorTime,
        timezone,
        retentionHours,
        minBackupsToKeep: Math.max(0, Math.round(minBackupsToKeep)),
        selectionMode,
        includeStopped,
        targets,
      });
      await onSaved();
      onToast('success', 'Schedule and retention settings saved.');
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleTogglePause = async () => {
    if (!policy) return;
    try {
      if (policy.paused) {
        await api.resumePolicy(policy.id);
        onToast('success', 'Backup schedule resumed.');
      } else {
        await api.pausePolicy(policy.id);
        onToast('success', 'Backup schedule paused.');
      }
      await onSaved();
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handlePruneNow = async () => {
    if (!policy) return;
    setPruning(true);
    try {
      const res = await api.pruneNow(policy.id);
      onToast(
        'success',
        `Pruned ${res.result.prunedSnapshots} expired snapshot(s) (${res.result.remoteDeletesSucceeded}/${res.result.remoteDeletesAttempted} remote deletions).`,
      );
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setPruning(false);
    }
  };

  if (!policy) {
    return <div className="text-sm text-slate-400">Loading backup policy...</div>;
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold text-white">Schedule & Retention</h2>
          <p className="text-sm text-slate-400">
            Control how often backups run, exact start time alignment, and how long backups are kept.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => void handleTogglePause()}
            className={`inline-flex items-center gap-2 rounded-lg border px-3.5 py-2 text-sm font-medium cursor-pointer ${
              policy.paused
                ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25'
                : 'border-amber-500/40 bg-amber-500/15 text-amber-300 hover:bg-amber-500/25'
            }`}
          >
            {policy.paused ? <Play className="h-4 w-4" /> : <Pause className="h-4 w-4" />}
            {policy.paused ? 'Resume Schedule' : 'Pause Schedule'}
          </button>
          <button
            disabled={saving}
            onClick={() => void handleSave()}
            className="inline-flex items-center gap-2 rounded-lg bg-sky-500 px-4 py-2 text-sm font-medium text-slate-950 hover:bg-sky-400 disabled:opacity-50 cursor-pointer"
          >
            <Save className="h-4 w-4" />
            {saving ? 'Saving...' : 'Save Settings'}
          </button>
        </div>
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-5 lg:col-span-2">
          <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-5 space-y-4">
            <h3 className="text-sm font-semibold text-white">Frequency & Time Alignment</h3>
            <div>
              <span className="text-xs text-slate-400">Run every N hours</span>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                {HOUR_PRESETS.map((h) => (
                  <button
                    key={h}
                    type="button"
                    onClick={() => setIntervalHours(h)}
                    className={`rounded-lg border px-3 py-1.5 text-sm font-medium cursor-pointer ${
                      intervalHours === h
                        ? 'border-sky-400 bg-sky-500/20 text-sky-300'
                        : 'border-slate-700 bg-slate-950 text-slate-300 hover:border-slate-600'
                    }`}
                  >
                    {h}h
                  </button>
                ))}
                <div className="flex items-center gap-2 pl-2">
                  <span className="text-xs text-slate-400">Custom:</span>
                  <input
                    type="number"
                    min={1}
                    max={720}
                    value={intervalHours}
                    onChange={(e) => setIntervalHours(Math.max(1, Number(e.target.value) || 1))}
                    className="w-20 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-sm text-white"
                  />
                  <span className="text-xs text-slate-400">hours</span>
                </div>
              </div>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <label className="block space-y-1">
                <span className="text-xs text-slate-400">Anchor Start Time (HH:MM)</span>
                <input
                  type="time"
                  value={anchorTime}
                  onChange={(e) => setAnchorTime(e.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-xs text-slate-400">Timezone (IANA)</span>
                <select
                  value={timezone}
                  onChange={(e) => setTimezone(e.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                >
                  {Array.from(new Set([...COMMON_TIMEZONES, timezone])).map((tz) => (
                    <option key={tz} value={tz}>
                      {tz}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </div>

          <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-white">Kept Duration (Retention Policy)</h3>
              <button
                disabled={pruning}
                onClick={() => void handlePruneNow()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-700 disabled:opacity-50 cursor-pointer"
              >
                <Trash2 className="h-3.5 w-3.5" />
                {pruning ? 'Pruning...' : 'Prune Expired Now'}
              </button>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1">
                <span className="text-xs text-slate-400">Keep backups for</span>
                <div className="flex gap-2">
                  <input
                    type="number"
                    min={1}
                    max={3650}
                    value={retentionValue}
                    onChange={(e) => setRetentionValue(Math.max(1, Number(e.target.value) || 1))}
                    className="w-28 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                  />
                  <select
                    value={retentionUnit}
                    onChange={(e) => setRetentionUnit(e.target.value as 'days' | 'hours')}
                    className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                  >
                    <option value="days">Days</option>
                    <option value="hours">Hours</option>
                  </select>
                </div>
              </div>

              <label className="block space-y-1">
                <span className="text-xs text-slate-400">Safety floor (min valid backups kept)</span>
                <input
                  type="number"
                  min={0}
                  max={50}
                  value={minBackupsToKeep}
                  onChange={(e) => setMinBackupsToKeep(Math.max(0, Number(e.target.value) || 0))}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                />
              </label>
            </div>
            <p className="text-xs text-slate-400">
              Expired snapshots are deleted from both Google Drive and OneDrive while always preserving at least{' '}
              <span className="text-slate-200">{minBackupsToKeep}</span> valid backup(s) per container.
            </p>
          </div>

          <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-5 space-y-4">
            <h3 className="text-sm font-semibold text-white">Target Providers & Container Scope</h3>
            <div className="flex flex-wrap gap-3">
              {(['google_drive', 'onedrive'] as CloudProviderId[]).map((id) => (
                <label
                  key={id}
                  className={`flex items-center gap-2 rounded-lg border px-3.5 py-2 text-sm cursor-pointer ${
                    targets.includes(id)
                      ? 'border-sky-500/40 bg-sky-500/15 text-sky-200'
                      : 'border-slate-700 bg-slate-950 text-slate-400'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={targets.includes(id)}
                    onChange={() => toggleTarget(id)}
                    className="h-4 w-4 accent-sky-500"
                  />
                  {id === 'google_drive' ? 'Google Drive' : 'OneDrive'}
                </label>
              ))}
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block space-y-1">
                <span className="text-xs text-slate-400">Container Selection</span>
                <select
                  value={selectionMode}
                  onChange={(e) => setSelectionMode(e.target.value as 'all' | 'selected')}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                >
                  <option value="all">All detected containers (auto-include new)</option>
                  <option value="selected">Selected containers only ({policy.containerNames.length})</option>
                </select>
              </label>

              <label className="flex items-center gap-2 pt-5 text-sm text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={includeStopped}
                  onChange={(e) => setIncludeStopped(e.target.checked)}
                  className="h-4 w-4 accent-sky-500"
                />
                Include stopped/exited containers
              </label>
            </div>
          </div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-5 h-fit space-y-4">
          <div className="flex items-center gap-2 text-white">
            <CalendarClock className="h-4 w-4 text-sky-400" />
            <h3 className="text-sm font-semibold">Upcoming Runs Preview</h3>
          </div>
          <div className="text-xs text-slate-400">
            Status:{' '}
            <span className={policy.paused ? 'text-amber-300' : 'text-emerald-300'}>
              {policy.paused ? 'Paused' : 'Active'}
            </span>
          </div>
          <div className="text-xs text-slate-400">
            Last run: <span className="text-slate-200">{formatDateTime(policy.lastRunAt)}</span>
          </div>
          <div className="space-y-2 border-t border-slate-800 pt-3">
            {upcomingRuns.length === 0 ? (
              <p className="text-xs text-slate-500">Enter a valid time &amp; interval to preview.</p>
            ) : (
              upcomingRuns.map((iso, i) => (
                <div
                  key={iso}
                  className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-xs"
                >
                  <span className="text-slate-400">Run {i + 1}</span>
                  <span className="font-mono text-slate-200">
                    {new Intl.DateTimeFormat(undefined, {
                      timeZone: timezone,
                      month: 'short',
                      day: 'numeric',
                      hour: '2-digit',
                      minute: '2-digit',
                    }).format(new Date(iso))}{' '}
                    ({timezone})
                  </span>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
