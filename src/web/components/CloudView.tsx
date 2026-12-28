import { useState } from 'react';
import {
  CheckCircle2,
  Cloud,
  FolderOpen,
  FolderPlus,
  LogIn,
  LogOut,
  RefreshCw,
} from 'lucide-react';
import {
  api,
  type CloudProviderId,
  type HealthResponse,
  type ProviderStatus,
  type RemoteFolder,
} from '../api';

interface CloudViewProps {
  health: HealthResponse | null;
  providers: ProviderStatus[];
  onRefresh: () => Promise<void>;
  onToast: (type: 'success' | 'error', text: string) => void;
}

export function CloudView({ health, providers, onRefresh, onToast }: CloudViewProps) {
  const [foldersByProvider, setFoldersByProvider] = useState<Record<string, RemoteFolder[]>>({});
  const [newFolderName, setNewFolderName] = useState<Record<string, string>>({});
  const [loadingProvider, setLoadingProvider] = useState<string | null>(null);

  const loadFolders = async (providerId: CloudProviderId) => {
    setLoadingProvider(providerId);
    try {
      const res = await api.listFolders(providerId);
      setFoldersByProvider((prev) => ({ ...prev, [providerId]: res.folders }));
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingProvider(null);
    }
  };

  const handleSelectFolder = async (providerId: CloudProviderId, folder: RemoteFolder) => {
    try {
      await api.selectFolder(providerId, folder);
      await onRefresh();
      onToast('success', `Backup folder set to "${folder.name}".`);
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleCreateFolder = async (providerId: CloudProviderId) => {
    const name = (newFolderName[providerId] ?? '').trim();
    if (!name) return;
    try {
      const res = await api.createFolder(providerId, name);
      await api.selectFolder(providerId, res.folder);
      setNewFolderName((prev) => ({ ...prev, [providerId]: '' }));
      await loadFolders(providerId);
      await onRefresh();
      onToast('success', `Created & selected folder "${res.folder.name}".`);
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleDisconnect = async (providerId: CloudProviderId) => {
    try {
      await api.disconnectProvider(providerId);
      setFoldersByProvider((prev) => ({ ...prev, [providerId]: [] }));
      await onRefresh();
      onToast('success', 'Disconnected cloud account.');
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const startSignIn = async (providerId: CloudProviderId) => {
    try {
      const { authUrl } = await api.startOAuth(providerId);
      window.location.href = authUrl;
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold text-white">Cloud Storage Connections</h2>
        <p className="text-sm text-slate-400">
          Sign in with Google Drive and OneDrive using OAuth 2.0. Tokens are encrypted at rest with AES-256-GCM.
        </p>
      </div>

      {health && !health.config.encryptionKeyConfigured && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-sm text-rose-200">
          <p className="font-medium">APP_ENCRYPTION_KEY is required before signing in</p>
          <p className="mt-1 text-xs text-rose-200/80">
            Generate a key on Ubuntu with{' '}
            <code className="rounded bg-slate-950 px-1.5 py-0.5 font-mono">openssl rand -hex 32</code>{' '}
            and set it in your <code className="font-mono">.env</code> file, then restart Containerbacker.
          </p>
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        {providers.map((p) => {
          const folders = foldersByProvider[p.id] ?? [];
          const envPrefix = p.id === 'google_drive' ? 'GOOGLE' : 'ONEDRIVE';
          const canSignIn = Boolean(health?.config.encryptionKeyConfigured && p.envConfigured);

          return (
            <div
              key={p.id}
              className="flex flex-col rounded-xl border border-slate-800 bg-slate-900/60 p-5 space-y-4"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-3">
                  <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-slate-800 text-sky-400">
                    <Cloud className="h-5 w-5" />
                  </div>
                  <div>
                    <h3 className="font-semibold text-white">{p.displayName}</h3>
                    <p className="text-xs text-slate-400">
                      {p.connected
                        ? p.accountEmail || p.accountName || 'Connected account'
                        : p.envConfigured
                          ? 'Ready to sign in'
                          : 'OAuth env vars missing'}
                    </p>
                  </div>
                </div>
                <span
                  className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-medium ${
                    p.connected
                      ? 'border-emerald-500/30 bg-emerald-500/15 text-emerald-300'
                      : 'border-slate-700 bg-slate-800 text-slate-400'
                  }`}
                >
                  {p.connected && <CheckCircle2 className="h-3 w-3" />}
                  {p.connected ? 'Connected' : 'Disconnected'}
                </span>
              </div>

              {p.lastError && (
                <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">
                  {p.lastError}
                </div>
              )}

              {!p.envConfigured && (
                <div className="rounded-lg border border-slate-800 bg-slate-950 p-3 text-xs text-slate-400 space-y-1">
                  <p>
                    Set <code className="text-slate-200">{envPrefix}_CLIENT_ID</code> and{' '}
                    <code className="text-slate-200">{envPrefix}_CLIENT_SECRET</code> in{' '}
                    <code className="text-slate-200">.env</code>.
                  </p>
                  <p className="truncate">
                    Redirect URI:{' '}
                    <code className="text-sky-300">{p.redirectUri}</code>
                  </p>
                </div>
              )}

              {p.connected && (
                <div className="rounded-lg border border-slate-800 bg-slate-950 p-3.5 space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="text-xs">
                      <span className="text-slate-400">Target Backup Folder: </span>
                      <span className="font-mono text-sky-300">
                        {p.folderPath || (p.folderName ? `/${p.folderName}` : '/containerbacker (auto)')}
                      </span>
                      <div className="mt-0.5 font-mono text-[11px] text-slate-500">
                        Saves to: {(p.folderPath || (p.folderName ? `/${p.folderName}` : '/containerbacker')).replace(/\/+$/, '')}/&#123;container_name&#125;/&#123;YYYY-MM-DD_HH-mm-ssZ&#125;
                      </div>
                    </div>
                    <button
                      onClick={() => void loadFolders(p.id)}
                      disabled={loadingProvider === p.id}
                      className="inline-flex items-center gap-1 rounded border border-slate-700 px-2 py-1 text-xs text-slate-300 hover:bg-slate-800 cursor-pointer"
                    >
                      <FolderOpen className="h-3.5 w-3.5" />
                      {loadingProvider === p.id ? 'Loading...' : 'Browse Folders'}
                    </button>
                  </div>

                  {folders.length > 0 && (
                    <div className="max-h-40 overflow-y-auto space-y-1 border-t border-slate-800 pt-2">
                      {folders.map((f) => (
                        <button
                          key={f.id}
                          onClick={() => void handleSelectFolder(p.id, f)}
                          className={`flex w-full items-center justify-between rounded px-2.5 py-1.5 text-left text-xs cursor-pointer ${
                            p.folderId === f.id
                              ? 'bg-sky-500/20 text-sky-200'
                              : 'text-slate-300 hover:bg-slate-800'
                          }`}
                        >
                          <span className="truncate">{f.name}</span>
                          {p.folderId === f.id && (
                            <span className="text-[10px] font-medium text-sky-300">Selected</span>
                          )}
                        </button>
                      ))}
                    </div>
                  )}

                  <div className="flex gap-2">
                    <input
                      value={newFolderName[p.id] ?? ''}
                      onChange={(e) =>
                        setNewFolderName((prev) => ({ ...prev, [p.id]: e.target.value }))
                      }
                      placeholder="New folder name..."
                      className="flex-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-white"
                    />
                    <button
                      onClick={() => void handleCreateFolder(p.id)}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs text-slate-200 hover:bg-slate-700 cursor-pointer"
                    >
                      <FolderPlus className="h-3.5 w-3.5" />
                      Create
                    </button>
                  </div>
                </div>
              )}

              <div className="mt-auto flex flex-wrap items-center gap-2 pt-2">
                {!p.connected ? (
                  <button
                    disabled={!canSignIn}
                    onClick={() => void startSignIn(p.id)}
                    className="inline-flex items-center gap-2 rounded-lg bg-sky-500 px-4 py-2 text-sm font-medium text-slate-950 hover:bg-sky-400 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
                  >
                    <LogIn className="h-4 w-4" />
                    Sign in with {p.displayName}
                  </button>
                ) : (
                  <>
                    <button
                      disabled={!canSignIn}
                      onClick={() => void startSignIn(p.id)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-xs text-slate-200 hover:bg-slate-700 disabled:opacity-40 cursor-pointer"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      Re-authenticate
                    </button>
                    <button
                      onClick={() => void handleDisconnect(p.id)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300 hover:bg-rose-500/20 cursor-pointer"
                    >
                      <LogOut className="h-3.5 w-3.5" />
                      Disconnect
                    </button>
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
