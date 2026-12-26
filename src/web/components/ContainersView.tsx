import { useMemo, useState } from 'react';
import {
  Eye,
  EyeOff,
  FileJson,
  HardDrive,
  Play,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import { api, type BackupPolicy, type ContainerSummary } from '../api';

interface ContainersViewProps {
  containers: ContainerSummary[];
  policy: BackupPolicy | null;
  onRefresh: () => Promise<ContainerSummary[]>;
  onBackupSingle: (containerId: string, containerName: string) => Promise<void>;
  onTogglePolicyContainer: (containerName: string) => Promise<void>;
  onToast: (type: 'success' | 'error', text: string) => void;
}

export function ContainersView({
  containers,
  policy,
  onRefresh,
  onBackupSingle,
  onTogglePolicyContainer,
  onToast,
}: ContainersViewProps) {
  const [search, setSearch] = useState('');
  const [stateFilter, setStateFilter] = useState<'all' | 'running' | 'stopped'>('all');
  const [manifestModal, setManifestModal] = useState<{
    containerName: string;
    manifest: Record<string, unknown>;
    envPreview: Array<{ key: string; value: string; sensitive: boolean }>;
  } | null>(null);
  const [showSecrets, setShowSecrets] = useState(false);
  const [rescanning, setRescanning] = useState(false);
  const [lastScannedAt, setLastScannedAt] = useState<string | null>(null);

  const handleRescan = async () => {
    setRescanning(true);
    try {
      const fresh = await onRefresh();
      const running = fresh.filter((c) => c.state === 'running').length;
      const stopped = fresh.length - running;
      setLastScannedAt(new Date().toLocaleTimeString());
      onToast(
        'success',
        `Docker rescanned: ${fresh.length} container(s) detected (${running} running, ${stopped} stopped).`,
      );
    } catch (err) {
      onToast('error', `Docker scan failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setRescanning(false);
    }
  };

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return containers.filter((c) => {
      if (stateFilter === 'running' && c.state !== 'running') return false;
      if (stateFilter === 'stopped' && c.state === 'running') return false;
      if (!q) return true;
      return (
        c.name.toLowerCase().includes(q) ||
        c.imageRef.toLowerCase().includes(q) ||
        (c.composeProject ?? '').toLowerCase().includes(q)
      );
    });
  }, [containers, search, stateFilter]);

  const openManifest = async (c: ContainerSummary) => {
    try {
      const res = await api.containerManifest(c.id);
      setShowSecrets(false);
      setManifestModal({
        containerName: c.name,
        manifest: res.manifest,
        envPreview: res.envPreview,
      });
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const isIncluded = (c: ContainerSummary) => {
    if (!policy) return false;
    if (policy.selectionMode === 'all') {
      return policy.includeStopped || c.state === 'running';
    }
    return policy.containerNames.includes(c.name);
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold text-white">Detected Containers</h2>
          <p className="text-sm text-slate-400">
            {containers.length} container(s) discovered from the host Docker Engine
            {lastScannedAt ? ` · Last scanned at ${lastScannedAt}` : '.'}
          </p>
        </div>
        <button
          disabled={rescanning}
          onClick={() => void handleRescan()}
          className="inline-flex items-center gap-2 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-200 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-60 cursor-pointer"
        >
          <RefreshCw className={`h-4 w-4 ${rescanning ? 'animate-spin' : ''}`} />
          {rescanning ? 'Rescanning...' : 'Rescan Docker'}
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <div className="relative flex-1 min-w-[220px]">
          <Search className="absolute left-3 top-2.5 h-4 w-4 text-slate-500" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search by container name, image, or Compose project..."
            className="w-full rounded-lg border border-slate-700 bg-slate-900 py-2 pl-9 pr-3 text-sm text-slate-100 placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
          />
        </div>
        <div className="inline-flex rounded-lg border border-slate-700 bg-slate-900 p-1 text-xs">
          {(['all', 'running', 'stopped'] as const).map((mode) => (
            <button
              key={mode}
              onClick={() => setStateFilter(mode)}
              className={`rounded-md px-3 py-1.5 font-medium capitalize cursor-pointer ${
                stateFilter === mode ? 'bg-sky-500 text-slate-950' : 'text-slate-400 hover:text-white'
              }`}
            >
              {mode}
            </button>
          ))}
        </div>
      </div>

      <div className="overflow-hidden rounded-xl border border-slate-800 bg-slate-900/60">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-slate-800 text-xs uppercase text-slate-400">
              <tr>
                <th className="px-4 py-3 font-medium">Policy</th>
                <th className="px-4 py-3 font-medium">Container</th>
                <th className="px-4 py-3 font-medium">State</th>
                <th className="px-4 py-3 font-medium">Image / ID</th>
                <th className="px-4 py-3 font-medium">Ports</th>
                <th className="px-4 py-3 font-medium">Mounts</th>
                <th className="px-4 py-3 font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {filtered.map((c) => {
                const included = isIncluded(c);
                return (
                  <tr key={c.id} className="hover:bg-slate-800/30">
                    <td className="px-4 py-3">
                      <input
                        type="checkbox"
                        checked={included}
                        disabled={!policy || policy.selectionMode === 'all'}
                        title={
                          policy?.selectionMode === 'all'
                            ? 'Switch policy selection mode to "Selected containers" in Schedule & Retention to customize individually.'
                            : 'Toggle container in backup policy'
                        }
                        onChange={() => void onTogglePolicyContainer(c.name)}
                        className="h-4 w-4 rounded border-slate-600 bg-slate-800 accent-sky-500 disabled:opacity-50"
                      />
                    </td>
                    <td className="px-4 py-3">
                      <div className="font-medium text-white">{c.name}</div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-slate-400">
                        <span className="font-mono">{c.shortId}</span>
                        {c.composeProject && (
                          <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 text-[10px] font-medium text-indigo-300">
                            {c.composeProject}
                            {c.composeService ? `:${c.composeService}` : ''}
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs font-medium ${
                          c.state === 'running'
                            ? 'border-emerald-500/30 bg-emerald-500/15 text-emerald-300'
                            : 'border-slate-600 bg-slate-800 text-slate-300'
                        }`}
                      >
                        <span
                          className={`h-1.5 w-1.5 rounded-full ${
                            c.state === 'running' ? 'bg-emerald-400' : 'bg-slate-400'
                          }`}
                        />
                        {c.state}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <div className="max-w-[260px] truncate font-mono text-xs text-slate-200" title={c.imageRef}>
                        {c.imageRef}
                      </div>
                      <div className="font-mono text-[11px] text-slate-500">
                        {c.imageId.slice(0, 19)}
                      </div>
                    </td>
                    <td className="px-4 py-3 font-mono text-xs text-slate-300">
                      {c.ports.length === 0 ? (
                        <span className="text-slate-500">—</span>
                      ) : (
                        <div className="space-y-0.5">
                          {c.ports.slice(0, 3).map((p, idx) => (
                            <div key={idx}>
                              {p.hostPort || '*'}:{p.containerPort}
                            </div>
                          ))}
                          {c.ports.length > 3 && (
                            <div className="text-slate-500">+{c.ports.length - 3} more</div>
                          )}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-400">
                      {c.mounts.length === 0 ? (
                        <span className="text-slate-500">—</span>
                      ) : (
                        <span className="inline-flex items-center gap-1">
                          <HardDrive className="h-3.5 w-3.5" />
                          {c.mounts.length} mount{c.mounts.length > 1 ? 's' : ''}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          onClick={() => void openManifest(c)}
                          className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs text-slate-200 hover:bg-slate-700 cursor-pointer"
                        >
                          <FileJson className="h-3.5 w-3.5" />
                          Manifest
                        </button>
                        <button
                          onClick={() => void onBackupSingle(c.id, c.name)}
                          className="inline-flex items-center gap-1 rounded-md bg-sky-500/20 px-2.5 py-1.5 text-xs font-medium text-sky-300 hover:bg-sky-500/30 cursor-pointer"
                        >
                          <Play className="h-3.5 w-3.5" />
                          Backup
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
              {filtered.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-5 py-10 text-center text-sm text-slate-400">
                    No containers match the current filter.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {manifestModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="flex max-h-[85vh] w-full max-w-3xl flex-col rounded-2xl border border-slate-700 bg-slate-900 shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-800 px-5 py-4">
              <div>
                <h3 className="font-semibold text-white">
                  Deployment Manifest — {manifestModal.containerName}
                </h3>
                <p className="text-xs text-slate-400">
                  Saved alongside image.tar.gz so this container can be recreated offline.
                </p>
              </div>
              <button
                onClick={() => setManifestModal(null)}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-white cursor-pointer"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="overflow-y-auto p-5 space-y-4">
              <div>
                <div className="mb-2 flex items-center justify-between">
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                    Environment Variables ({manifestModal.envPreview.length})
                  </h4>
                  <button
                    onClick={() => setShowSecrets((v) => !v)}
                    className="inline-flex items-center gap-1 text-xs text-sky-400 hover:text-sky-300 cursor-pointer"
                  >
                    {showSecrets ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                    {showSecrets ? 'Mask secrets' : 'Reveal secrets'}
                  </button>
                </div>
                <div className="max-h-48 overflow-y-auto rounded-lg border border-slate-800 bg-slate-950 p-3 font-mono text-xs space-y-1">
                  {manifestModal.envPreview.length === 0 ? (
                    <span className="text-slate-500">No environment variables</span>
                  ) : (
                    manifestModal.envPreview.map((e, i) => (
                      <div key={i} className="truncate">
                        <span className="text-sky-300">{e.key}</span>
                        <span className="text-slate-500">=</span>
                        <span className={e.sensitive && !showSecrets ? 'text-amber-400' : 'text-slate-300'}>
                          {e.sensitive && !showSecrets ? '••••••••' : e.value}
                        </span>
                      </div>
                    ))
                  )}
                </div>
              </div>

              <div>
                <h4 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
                  Full Manifest Preview (env masked)
                </h4>
                <pre className="overflow-x-auto rounded-lg border border-slate-800 bg-slate-950 p-3 font-mono text-xs text-slate-300">
                  {JSON.stringify(
                    {
                      ...manifestModal.manifest,
                      env: manifestModal.envPreview.map((e) =>
                        e.sensitive && !showSecrets ? `${e.key}=••••••••` : `${e.key}=${e.value}`,
                      ),
                    },
                    null,
                    2,
                  )}
                </pre>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
