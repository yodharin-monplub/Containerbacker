import { useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Cloud,
  Container,
  Play,
  RefreshCw,
  ShieldAlert,
} from 'lucide-react';
import type {
  BackupPolicy,
  BackupRunRecord,
  HealthResponse,
  ProviderStatus,
} from '../api';
import { formatDateTime } from '../api';

interface OverviewViewProps {
  health: HealthResponse | null;
  providers: ProviderStatus[];
  policy: BackupPolicy | null;
  runs: BackupRunRecord[];
  onRunNow: () => Promise<void>;
  onNavigate: (tab: string) => void;
  onRefresh: () => Promise<void>;
  busy: boolean;
}

const statusColors: Record<string, string> = {
  success: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
  partial: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
  failed: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
  running: 'bg-sky-500/15 text-sky-300 border-sky-500/30',
  skipped: 'bg-slate-500/15 text-slate-300 border-slate-500/30',
};

export function OverviewView({
  health,
  providers,
  policy,
  runs,
  onRunNow,
  onNavigate,
  onRefresh,
  busy,
}: OverviewViewProps) {
  const [refreshing, setRefreshing] = useState(false);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setRefreshing(false);
    }
  };

  const missingSetup: string[] = [];
  if (health && !health.config.encryptionKeyConfigured) {
    missingSetup.push('APP_ENCRYPTION_KEY is missing in .env (required to store OAuth tokens and Discord bot token safely).');
  }
  if (health && !health.config.googleConfigured) {
    missingSetup.push('Google Drive OAuth credentials (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET) are not configured yet.');
  }
  if (health && !health.config.onedriveConfigured) {
    missingSetup.push('OneDrive OAuth credentials (ONEDRIVE_CLIENT_ID / ONEDRIVE_CLIENT_SECRET) are not configured yet.');
  }
  if (health && !health.discord.configured) {
    missingSetup.push('Discord failure bot is not configured yet (Alerts & Logs tab).');
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold text-white">Overview</h2>
          <p className="text-sm text-slate-400">
            Monitor host Docker containers, cloud backups, and schedule health.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            disabled={refreshing}
            onClick={() => void handleRefresh()}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-200 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-60 cursor-pointer"
          >
            <RefreshCw className={`h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} />
            {refreshing ? 'Refreshing...' : 'Refresh'}
          </button>
          <button
            onClick={() => void onRunNow()}
            disabled={busy || !policy || policy.isRunning}
            className="inline-flex items-center gap-2 rounded-lg bg-sky-500 px-4 py-2 text-sm font-medium text-slate-950 hover:bg-sky-400 disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
          >
            <Play className="h-4 w-4" />
            {policy?.isRunning ? 'Backup Running...' : 'Run Backup Now'}
          </button>
        </div>
      </div>

      {missingSetup.length > 0 && (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-4">
          <div className="flex items-start gap-3">
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
            <div className="space-y-1.5 text-sm">
              <p className="font-medium text-amber-200">Setup Checklist</p>
              <ul className="list-disc space-y-1 pl-5 text-amber-100/90">
                {missingSetup.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      )}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <div className="flex items-center justify-between text-slate-400">
            <span className="text-xs font-medium uppercase tracking-wider">Docker Engine</span>
            <Container className="h-4 w-4 text-sky-400" />
          </div>
          <p className="mt-2 text-2xl font-semibold text-white">
            {health?.docker.reachable ? `${health.docker.containersTotal}` : 'Offline'}
          </p>
          <p className="mt-1 text-xs text-slate-400">
            {health?.docker.reachable
              ? `${health.docker.containersRunning} running · ${health.docker.containersStopped} stopped · v${health.docker.version}`
              : health?.docker.error || 'Checking socket...'}
          </p>
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <div className="flex items-center justify-between text-slate-400">
            <span className="text-xs font-medium uppercase tracking-wider">Schedule</span>
            <Clock className="h-4 w-4 text-indigo-400" />
          </div>
          <p className="mt-2 text-2xl font-semibold text-white">
            {policy ? `Every ${policy.intervalHours}h` : '—'}
          </p>
          <p className="mt-1 text-xs text-slate-400">
            {policy?.paused
              ? `Paused · Anchor ${policy.anchorTime} (${policy.timezone})`
              : policy
                ? `Next: ${formatDateTime(policy.nextRunAt)}`
                : 'No policy'}
          </p>
        </div>

        <div
          onClick={() => onNavigate('cloud')}
          className="cursor-pointer rounded-xl border border-slate-800 bg-slate-900/70 p-4 hover:border-slate-700"
        >
          <div className="flex items-center justify-between text-slate-400">
            <span className="text-xs font-medium uppercase tracking-wider">Cloud Targets</span>
            <Cloud className="h-4 w-4 text-emerald-400" />
          </div>
          <div className="mt-2 flex flex-wrap gap-2">
            {providers.map((p) => (
              <span
                key={p.id}
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${
                  p.connected
                    ? 'border-emerald-500/30 bg-emerald-500/15 text-emerald-300'
                    : 'border-slate-700 bg-slate-800 text-slate-400'
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    p.connected ? 'bg-emerald-400' : 'bg-slate-500'
                  }`}
                />
                {p.displayName}
              </span>
            ))}
          </div>
          <p className="mt-2 text-xs text-slate-400">Click to sign in or change backup folder</p>
        </div>

        <div
          onClick={() => onNavigate('alerts')}
          className="cursor-pointer rounded-xl border border-slate-800 bg-slate-900/70 p-4 hover:border-slate-700"
        >
          <div className="flex items-center justify-between text-slate-400">
            <span className="text-xs font-medium uppercase tracking-wider">Discord Alerts</span>
            {health?.discord.enabled && health?.discord.configured ? (
              <CheckCircle2 className="h-4 w-4 text-emerald-400" />
            ) : (
              <ShieldAlert className="h-4 w-4 text-amber-400" />
            )}
          </div>
          <p className="mt-2 text-2xl font-semibold text-white">
            {health?.discord.configured
              ? health.discord.enabled
                ? 'Active'
                : 'Disabled'
              : 'Not Set'}
          </p>
          <p className="mt-1 text-xs text-slate-400">
            {health?.discord.configured
              ? 'Notifies on export, auth & upload failures'
              : 'Configure webhook in Alerts & Logs'}
          </p>
        </div>
      </div>

      <div className="rounded-xl border border-slate-800 bg-slate-900/60">
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Activity className="h-4 w-4 text-sky-400" />
            <h3 className="text-sm font-semibold text-white">Recent Backup Runs</h3>
          </div>
          <button
            onClick={() => onNavigate('backups')}
            className="text-xs font-medium text-sky-400 hover:text-sky-300 cursor-pointer"
          >
            Browse snapshots →
          </button>
        </div>
        {runs.length === 0 ? (
          <div className="px-5 py-10 text-center text-sm text-slate-400">
            No backup runs recorded yet. Connect Google Drive or OneDrive and click{' '}
            <span className="text-slate-200">Run Backup Now</span>.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-slate-800 text-xs uppercase text-slate-400">
                <tr>
                  <th className="px-5 py-3 font-medium">Run</th>
                  <th className="px-5 py-3 font-medium">Trigger</th>
                  <th className="px-5 py-3 font-medium">Status</th>
                  <th className="px-5 py-3 font-medium">Containers</th>
                  <th className="px-5 py-3 font-medium">Started</th>
                  <th className="px-5 py-3 font-medium">Finished</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {runs.slice(0, 8).map((r) => (
                  <tr key={r.id} className="hover:bg-slate-800/30">
                    <td className="px-5 py-3 font-mono text-xs text-slate-300">#{r.id}</td>
                    <td className="px-5 py-3 capitalize text-slate-300">
                      {r.trigger.replace('_', ' ')}
                    </td>
                    <td className="px-5 py-3">
                      <span
                        className={`inline-flex rounded-full border px-2 py-0.5 text-xs font-medium capitalize ${
                          statusColors[r.status] || statusColors.skipped
                        }`}
                      >
                        {r.status}
                      </span>
                    </td>
                    <td className="px-5 py-3 text-slate-300">
                      {r.succeededContainers}/{r.totalContainers} ok
                      {r.failedContainers > 0 && (
                        <span className="ml-2 text-rose-400">({r.failedContainers} failed)</span>
                      )}
                    </td>
                    <td className="px-5 py-3 text-xs text-slate-400">
                      {formatDateTime(r.startedAt)}
                    </td>
                    <td className="px-5 py-3 text-xs text-slate-400">
                      {formatDateTime(r.finishedAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
