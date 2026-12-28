import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Cloud,
  Database,
  Eye,
  EyeOff,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  X,
} from 'lucide-react';
import {
  api,
  formatBytes,
  formatDateTime,
  type CloudProviderId,
  type LocalBackupItem,
  type RemoteBackupItem,
  type RestorePreview,
} from '../api';

interface BackupsViewProps {
  onToast: (type: 'success' | 'error', text: string) => void;
  onRefreshHost: () => Promise<void>;
}

type SourceTab = 'local' | CloudProviderId;

export function BackupsView({ onToast, onRefreshHost }: BackupsViewProps) {
  const [source, setSource] = useState<SourceTab>('local');
  const [localBackups, setLocalBackups] = useState<LocalBackupItem[]>([]);
  const [remoteBackups, setRemoteBackups] = useState<RemoteBackupItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [restoreTarget, setRestoreTarget] = useState<{
    source: SourceTab;
    snapshotId?: number;
    snapshotName: string;
    remoteFolderId?: string;
    preview: RestorePreview;
    provider: CloudProviderId;
  } | null>(null);
  const [overrideName, setOverrideName] = useState('');
  const [conflictStrategy, setConflictStrategy] = useState<'abort' | 'replace' | 'copy'>('copy');
  const [startAfterCreate, setStartAfterCreate] = useState(true);
  const [showEnvSecrets, setShowEnvSecrets] = useState(false);
  const [restoring, setRestoring] = useState(false);

  const loadSource = async (tab: SourceTab) => {
    setLoading(true);
    setError(null);
    try {
      if (tab === 'local') {
        const res = await api.localBackups();
        setLocalBackups(res.backups);
      } else {
        const res = await api.remoteBackups(tab);
        setRemoteBackups(res.backups);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadSource(source);
  }, [source]);

  const openRestorePreview = async (input: {
    source: SourceTab;
    snapshotId?: number;
    snapshotName: string;
    remoteFolderId?: string;
  }) => {
    try {
      const res = await api.previewRestore(input);
      setOverrideName('');
      setShowEnvSecrets(false);
      setStartAfterCreate(true);
      setConflictStrategy(res.preview.conflicts.length > 0 ? 'copy' : 'abort');
      setRestoreTarget({
        ...input,
        preview: res.preview,
        provider: res.provider,
      });
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const executeRestore = async () => {
    if (!restoreTarget) return;
    setRestoring(true);
    try {
      const res = await api.executeRestore({
        source: restoreTarget.source,
        snapshotId: restoreTarget.snapshotId,
        snapshotName: restoreTarget.snapshotName,
        remoteFolderId: restoreTarget.remoteFolderId,
        conflictStrategy,
        containerNameOverride: overrideName.trim() || undefined,
        startAfterCreate,
      });
      onToast(
        'success',
        `Redeployed "${res.result.containerName}" (${res.result.imageRef})${
          res.result.started ? ' and started it.' : '.'
        }`,
      );
      setRestoreTarget(null);
      await onRefreshHost();
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setRestoring(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold text-white">Backups & Verified Redeploy</h2>
          <p className="text-sm text-slate-400">
            Every snapshot includes image.tar.gz, manifest.json, and checksums.sha256 verified before restore.
          </p>
        </div>
        <button
          onClick={() => void loadSource(source)}
          className="inline-flex items-center gap-2 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-200 hover:bg-slate-800 cursor-pointer"
        >
          <RefreshCw className="h-4 w-4" />
          Refresh
        </button>
      </div>

      <div className="inline-flex rounded-lg border border-slate-700 bg-slate-900 p-1 text-sm">
        <button
          onClick={() => setSource('local')}
          className={`inline-flex items-center gap-2 rounded-md px-3 py-1.5 font-medium cursor-pointer ${
            source === 'local' ? 'bg-sky-500 text-slate-950' : 'text-slate-400 hover:text-white'
          }`}
        >
          <Database className="h-4 w-4" />
          Backup History
        </button>
        <button
          onClick={() => setSource('google_drive')}
          className={`inline-flex items-center gap-2 rounded-md px-3 py-1.5 font-medium cursor-pointer ${
            source === 'google_drive' ? 'bg-sky-500 text-slate-950' : 'text-slate-400 hover:text-white'
          }`}
        >
          <Cloud className="h-4 w-4" />
          Google Drive
        </button>
        <button
          onClick={() => setSource('onedrive')}
          className={`inline-flex items-center gap-2 rounded-md px-3 py-1.5 font-medium cursor-pointer ${
            source === 'onedrive' ? 'bg-sky-500 text-slate-950' : 'text-slate-400 hover:text-white'
          }`}
        >
          <Cloud className="h-4 w-4" />
          OneDrive
        </button>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-sm text-rose-200">
          {error}
        </div>
      )}

      {loading ? (
        <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-10 text-center text-sm text-slate-400">
          Loading snapshots...
        </div>
      ) : source === 'local' ? (
        <div className="overflow-hidden rounded-xl border border-slate-800 bg-slate-900/60">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-slate-800 text-xs uppercase text-slate-400">
                <tr>
                  <th className="px-4 py-3 font-medium">Container & Snapshot</th>
                  <th className="px-4 py-3 font-medium">Image</th>
                  <th className="px-4 py-3 font-medium">Size & SHA-256</th>
                  <th className="px-4 py-3 font-medium">Cloud Uploads</th>
                  <th className="px-4 py-3 font-medium">Created</th>
                  <th className="px-4 py-3 font-medium text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {localBackups.map((b) => {
                  const restorable = b.uploads.some((u) => u.status === 'success' && u.remoteFolderId);
                  return (
                    <tr key={b.id} className="hover:bg-slate-800/30">
                      <td className="px-4 py-3">
                        <div className="font-medium text-white">{b.containerName}</div>
                        <div className="font-mono text-[11px] text-slate-400">{b.snapshotName}</div>
                      </td>
                      <td className="px-4 py-3 font-mono text-xs text-slate-300">{b.imageRef}</td>
                      <td className="px-4 py-3">
                        <div className="text-xs text-slate-200">{formatBytes(b.archiveSizeBytes)}</div>
                        {b.sha256Archive && (
                          <div className="font-mono text-[10px] text-slate-500">
                            sha256:{b.sha256Archive.slice(0, 12)}…
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex flex-wrap gap-1.5">
                          {b.uploads.map((u) => (
                            <span
                              key={u.provider}
                              title={u.errorMessage || u.remoteFolderPath || ''}
                              className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                                u.status === 'success'
                                  ? 'border-emerald-500/30 bg-emerald-500/15 text-emerald-300'
                                  : 'border-rose-500/30 bg-rose-500/15 text-rose-300'
                              }`}
                            >
                              {u.provider === 'google_drive' ? 'GDrive' : 'OneDrive'}: {u.status}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-xs text-slate-400">
                        {formatDateTime(b.createdAt)}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <button
                          disabled={!restorable}
                          onClick={() =>
                            void openRestorePreview({
                              source: 'local',
                              snapshotId: b.id,
                              snapshotName: b.snapshotName,
                            })
                          }
                          className="inline-flex items-center gap-1.5 rounded-md bg-sky-500/20 px-3 py-1.5 text-xs font-medium text-sky-300 hover:bg-sky-500/30 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
                        >
                          <RotateCcw className="h-3.5 w-3.5" />
                          Restore / Redeploy
                        </button>
                      </td>
                    </tr>
                  );
                })}
                {localBackups.length === 0 && (
                  <tr>
                    <td colSpan={6} className="px-5 py-10 text-center text-sm text-slate-400">
                      No snapshots recorded yet.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl border border-slate-800 bg-slate-900/60">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-slate-800 text-xs uppercase text-slate-400">
                <tr>
                  <th className="px-4 py-3 font-medium">Folder</th>
                  <th className="px-4 py-3 font-medium">Container / Image</th>
                  <th className="px-4 py-3 font-medium">Archive Size</th>
                  <th className="px-4 py-3 font-medium">Bundle Integrity</th>
                  <th className="px-4 py-3 font-medium">Created</th>
                  <th className="px-4 py-3 font-medium text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {remoteBackups.map((r) => {
                  const complete = r.hasArchive && r.hasManifest && r.hasChecksums;
                  return (
                    <tr key={r.folderId} className="hover:bg-slate-800/30">
                      <td className="px-4 py-3 font-mono text-xs text-slate-200">{r.folderPath || r.folderName}</td>
                      <td className="px-4 py-3">
                        <div className="font-medium text-white">{r.containerName || 'Unknown'}</div>
                        <div className="font-mono text-xs text-slate-400">{r.imageRef || '—'}</div>
                      </td>
                      <td className="px-4 py-3 text-xs text-slate-300">
                        {formatBytes(r.archiveSizeBytes)}
                      </td>
                      <td className="px-4 py-3 text-xs">
                        {complete ? (
                          <span className="inline-flex items-center gap-1 text-emerald-300">
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            Complete bundle
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-amber-300">
                            <AlertTriangle className="h-3.5 w-3.5" />
                            Incomplete
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-xs text-slate-400">
                        {formatDateTime(r.createdAt)}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <button
                          disabled={!complete}
                          onClick={() =>
                            void openRestorePreview({
                              source,
                              remoteFolderId: r.folderId,
                              snapshotName: r.folderName,
                            })
                          }
                          className="inline-flex items-center gap-1.5 rounded-md bg-sky-500/20 px-3 py-1.5 text-xs font-medium text-sky-300 hover:bg-sky-500/30 disabled:opacity-40 cursor-pointer"
                        >
                          <RotateCcw className="h-3.5 w-3.5" />
                          Restore / Redeploy
                        </button>
                      </td>
                    </tr>
                  );
                })}
                {remoteBackups.length === 0 && (
                  <tr>
                    <td colSpan={6} className="px-5 py-10 text-center text-sm text-slate-400">
                      No backup folders found in this cloud provider.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {restoreTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="flex max-h-[90vh] w-full max-w-2xl flex-col rounded-2xl border border-slate-700 bg-slate-900 shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-800 px-5 py-4">
              <div>
                <h3 className="flex items-center gap-2 font-semibold text-white">
                  <ShieldCheck className="h-5 w-5 text-sky-400" />
                  Pre-Redeploy Preview
                </h3>
                <p className="text-xs text-slate-400">
                  Source: {restoreTarget.provider === 'google_drive' ? 'Google Drive' : 'OneDrive'} ·{' '}
                  SHA-256 will be verified before loading into Docker.
                </p>
              </div>
              <button
                onClick={() => setRestoreTarget(null)}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-white cursor-pointer"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="overflow-y-auto p-5 space-y-4 text-sm">
              <div className="grid gap-3 rounded-xl border border-slate-800 bg-slate-950 p-4 sm:grid-cols-2">
                <div>
                  <span className="text-xs text-slate-400">Saved Container Name</span>
                  <div className="font-mono text-white">{restoreTarget.preview.containerName}</div>
                </div>
                <div>
                  <span className="text-xs text-slate-400">Image Reference</span>
                  <div className="truncate font-mono text-sky-300">{restoreTarget.preview.imageRef}</div>
                </div>
                <div>
                  <span className="text-xs text-slate-400">Restart Policy</span>
                  <div className="text-slate-200">{restoreTarget.preview.restartPolicy.name}</div>
                </div>
                <div>
                  <span className="text-xs text-slate-400">Networks</span>
                  <div className="text-slate-200">
                    {restoreTarget.preview.networks.map((n) => n.name).join(', ') || 'default'}
                  </div>
                </div>
              </div>

              {restoreTarget.preview.conflicts.length > 0 && (
                <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200 space-y-1">
                  <div className="font-semibold">Conflicts Detected</div>
                  {restoreTarget.preview.conflicts.map((c, idx) => (
                    <div key={idx}>• {c.message}</div>
                  ))}
                </div>
              )}

              {restoreTarget.preview.warnings.length > 0 && (
                <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200 space-y-1">
                  <div className="font-semibold">Warnings</div>
                  {restoreTarget.preview.warnings.map((w, idx) => (
                    <div key={idx}>• {w.message}</div>
                  ))}
                </div>
              )}

              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="text-xs font-medium text-slate-400">
                    Saved Env Vars ({restoreTarget.preview.env.length})
                  </span>
                  <button
                    onClick={() => setShowEnvSecrets((v) => !v)}
                    className="inline-flex items-center gap-1 text-xs text-sky-400 cursor-pointer"
                  >
                    {showEnvSecrets ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                    {showEnvSecrets ? 'Hide' : 'Reveal'}
                  </button>
                </div>
                <div className="max-h-32 overflow-y-auto rounded-lg border border-slate-800 bg-slate-950 p-2.5 font-mono text-xs space-y-0.5">
                  {restoreTarget.preview.env.length === 0 ? (
                    <span className="text-slate-500">None</span>
                  ) : (
                    restoreTarget.preview.env.map((e, i) => (
                      <div key={i} className="truncate">
                        <span className="text-sky-300">{e.key}</span>=
                        <span className={e.sensitive && !showEnvSecrets ? 'text-amber-400' : 'text-slate-300'}>
                          {e.sensitive && !showEnvSecrets ? '••••••••' : e.value}
                        </span>
                      </div>
                    ))
                  )}
                </div>
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <label className="block space-y-1">
                  <span className="text-xs text-slate-400">Override Container Name (optional)</span>
                  <input
                    value={overrideName}
                    onChange={(e) => setOverrideName(e.target.value)}
                    placeholder={restoreTarget.preview.containerName}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-sky-500 focus:outline-none"
                  />
                </label>

                <label className="block space-y-1">
                  <span className="text-xs text-slate-400">If Container Already Exists</span>
                  <select
                    value={conflictStrategy}
                    onChange={(e) =>
                      setConflictStrategy(e.target.value as 'abort' | 'replace' | 'copy')
                    }
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-sky-500 focus:outline-none"
                  >
                    <option value="copy">Deploy as copy (safe)</option>
                    <option value="replace">Stop &amp; replace existing</option>
                    <option value="abort">Abort on conflict</option>
                  </select>
                </label>
              </div>

              <label className="flex items-center gap-2 text-sm text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={startAfterCreate}
                  onChange={(e) => setStartAfterCreate(e.target.checked)}
                  className="h-4 w-4 accent-sky-500"
                />
                Start container immediately after recreating
              </label>
            </div>

            <div className="flex items-center justify-end gap-3 border-t border-slate-800 px-5 py-4">
              <button
                onClick={() => setRestoreTarget(null)}
                className="rounded-lg border border-slate-700 px-4 py-2 text-sm text-slate-300 hover:bg-slate-800 cursor-pointer"
              >
                Cancel
              </button>
              <button
                disabled={restoring}
                onClick={() => void executeRestore()}
                className="inline-flex items-center gap-2 rounded-lg bg-sky-500 px-4 py-2 text-sm font-medium text-slate-950 hover:bg-sky-400 disabled:opacity-50 cursor-pointer"
              >
                <RotateCcw className="h-4 w-4" />
                {restoring ? 'Verifying & Redeploying...' : 'Verify & Redeploy'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
