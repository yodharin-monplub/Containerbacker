import { useCallback, useEffect, useState } from 'react';
import {
  ArchiveRestore,
  BellRing,
  CalendarClock,
  Cloud,
  Container,
  KeyRound,
  LayoutDashboard,
  X,
} from 'lucide-react';
import {
  api,
  setStoredAccessToken,
  type BackupPolicy,
  type BackupRunRecord,
  type ContainerSummary,
  type HealthResponse,
  type ProviderStatus,
} from './api';
import { AlertsLogsView } from './components/AlertsLogsView';
import { BackupsView } from './components/BackupsView';
import { CloudView } from './components/CloudView';
import { ContainersView } from './components/ContainersView';
import { OverviewView } from './components/OverviewView';
import { ScheduleView } from './components/ScheduleView';

type TabId = 'overview' | 'containers' | 'backups' | 'schedule' | 'cloud' | 'alerts';

const NAV_ITEMS: Array<{ id: TabId; label: string; icon: typeof LayoutDashboard }> = [
  { id: 'overview', label: 'Overview', icon: LayoutDashboard },
  { id: 'containers', label: 'Containers', icon: Container },
  { id: 'backups', label: 'Backups & Redeploy', icon: ArchiveRestore },
  { id: 'schedule', label: 'Schedule & Retention', icon: CalendarClock },
  { id: 'cloud', label: 'Cloud Storage', icon: Cloud },
  { id: 'alerts', label: 'Alerts & Logs', icon: BellRing },
];

export default function App() {
  const [tab, setTab] = useState<TabId>('overview');
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [containers, setContainers] = useState<ContainerSummary[]>([]);
  const [providers, setProviders] = useState<ProviderStatus[]>([]);
  const [policies, setPolicies] = useState<BackupPolicy[]>([]);
  const [runs, setRuns] = useState<BackupRunRecord[]>([]);
  const [toast, setToast] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [authNeeded, setAuthNeeded] = useState(false);
  const [tokenInput, setTokenInput] = useState('');

  const showToast = useCallback((type: 'success' | 'error', text: string) => {
    setToast({ type, text });
    window.setTimeout(() => {
      setToast((prev) => (prev?.text === text ? null : prev));
    }, 6000);
  }, []);

  const refreshAll = useCallback(async () => {
    try {
      const h = await api.health();
      setHealth(h);
      const [cRes, pRes, polRes, rRes] = await Promise.allSettled([
        api.containers(),
        api.providers(),
        api.policies(),
        api.runs(),
      ]);

      const rejected = [cRes, pRes, polRes, rRes].find(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );
      if (rejected && (rejected.reason as { status?: number })?.status === 401) {
        setAuthNeeded(true);
        return;
      }

      if (cRes.status === 'fulfilled') {
        setContainers(cRes.value.containers);
      } else {
        showToast(
          'error',
          cRes.reason instanceof Error ? cRes.reason.message : String(cRes.reason),
        );
      }
      if (pRes.status === 'fulfilled') setProviders(pRes.value.providers);
      if (polRes.status === 'fulfilled') setPolicies(polRes.value.policies);
      if (rRes.status === 'fulfilled') setRuns(rRes.value.runs);
      setAuthNeeded(false);
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status === 401) {
        setAuthNeeded(true);
      } else {
        showToast('error', err instanceof Error ? err.message : String(err));
      }
    }
  }, [showToast]);

  const rescanContainers = useCallback(async (): Promise<ContainerSummary[]> => {
    try {
      const [h, cRes] = await Promise.all([api.health(), api.containers()]);
      setHealth(h);
      setContainers(cRes.containers);
      setAuthNeeded(false);
      return cRes.containers;
    } catch (err) {
      if ((err as { status?: number }).status === 401) {
        setAuthNeeded(true);
      }
      throw err;
    }
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const tabParam = params.get('tab') as TabId | null;
    if (tabParam && NAV_ITEMS.some((i) => i.id === tabParam)) {
      setTab(tabParam);
    }
    const connected = params.get('oauth_connected');
    const oauthErr = params.get('oauth_error');
    if (connected) {
      showToast(
        'success',
        `Connected ${connected === 'google_drive' ? 'Google Drive' : 'OneDrive'} successfully.`,
      );
      window.history.replaceState({}, '', window.location.pathname);
    } else if (oauthErr) {
      showToast('error', `OAuth sign-in error: ${oauthErr}`);
      window.history.replaceState({}, '', window.location.pathname);
    }
    void refreshAll();
    const timer = window.setInterval(() => {
      void refreshAll();
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [refreshAll, showToast]);

  const primaryPolicy = policies[0] ?? null;

  const handleRunNow = async () => {
    if (!primaryPolicy) return;
    setBusy(true);
    try {
      await api.runPolicyNow(primaryPolicy.id);
      showToast('success', 'Backup started! Monitor progress in Overview and Alerts & Logs.');
      await refreshAll();
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleBackupSingle = async (containerId: string, containerName: string) => {
    if (!primaryPolicy) return;
    try {
      await api.runPolicyNow(primaryPolicy.id, [containerId]);
      showToast('success', `Started backup for container "${containerName}".`);
      await refreshAll();
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleTogglePolicyContainer = async (containerName: string) => {
    if (!primaryPolicy) return;
    const exists = primaryPolicy.containerNames.includes(containerName);
    const nextNames = exists
      ? primaryPolicy.containerNames.filter((n) => n !== containerName)
      : [...primaryPolicy.containerNames, containerName];
    try {
      await api.updatePolicy(primaryPolicy.id, { containerNames: nextNames });
      await refreshAll();
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    setStoredAccessToken(tokenInput.trim());
    setTokenInput('');
    await refreshAll();
  };

  if (authNeeded) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-950 p-4">
        <form
          onSubmit={(e) => void handleUnlock(e)}
          className="w-full max-w-sm rounded-2xl border border-slate-800 bg-slate-900 p-6 space-y-4 shadow-2xl"
        >
          <div className="flex items-center gap-2 text-white">
            <KeyRound className="h-5 w-5 text-sky-400" />
            <h1 className="text-lg font-semibold">Containerbacker Access</h1>
          </div>
          <p className="text-xs text-slate-400">
            This instance is protected by <code className="text-slate-200">APP_ACCESS_TOKEN</code>.
          </p>
          <input
            type="password"
            value={tokenInput}
            onChange={(e) => setTokenInput(e.target.value)}
            placeholder="Enter access token"
            className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-sky-500 focus:outline-none"
          />
          <button
            type="submit"
            className="w-full rounded-lg bg-sky-500 py-2 text-sm font-medium text-slate-950 hover:bg-sky-400 cursor-pointer"
          >
            Unlock Dashboard
          </button>
        </form>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <div className="flex min-h-screen">
        {/* Sidebar */}
        <aside className="hidden w-64 shrink-0 flex-col border-r border-slate-800 bg-slate-900/50 lg:flex">
          <div className="flex items-center gap-2.5 border-b border-slate-800 px-5 py-4">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-sky-500 text-slate-950">
              <ArchiveRestore className="h-5 w-5" />
            </div>
            <div>
              <div className="text-sm font-bold tracking-tight text-white">Containerbacker</div>
              <div className="text-[11px] text-slate-400">Docker Backup &amp; Redeploy</div>
            </div>
          </div>
          <nav className="flex-1 space-y-1 p-3">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  onClick={() => setTab(item.id)}
                  className={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition cursor-pointer ${
                    active
                      ? 'bg-sky-500/15 text-sky-300'
                      : 'text-slate-400 hover:bg-slate-800/70 hover:text-slate-100'
                  }`}
                >
                  <Icon className="h-4 w-4" />
                  {item.label}
                </button>
              );
            })}
          </nav>
          <div className="border-t border-slate-800 p-4 text-[11px] text-slate-500 space-y-1">
            <div>
              Docker:{' '}
              <span className={health?.docker.reachable ? 'text-emerald-400' : 'text-rose-400'}>
                {health?.docker.reachable ? `Online (v${health.docker.version})` : 'Offline'}
              </span>
            </div>
            <div className="truncate" title={health?.config.backupTempDir}>
              Staging: {health?.config.backupTempDir || './data/tmp'}
            </div>
          </div>
        </aside>

        {/* Main Content */}
        <div className="flex min-w-0 flex-1 flex-col">
          {/* Mobile nav */}
          <header className="flex items-center gap-2 overflow-x-auto border-b border-slate-800 bg-slate-900/70 px-4 py-2.5 lg:hidden">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.id}
                  onClick={() => setTab(item.id)}
                  className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium cursor-pointer ${
                    tab === item.id ? 'bg-sky-500 text-slate-950' : 'text-slate-400'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {item.label}
                </button>
              );
            })}
          </header>

          {toast && (
            <div className="fixed right-5 top-5 z-50 max-w-md">
              <div
                className={`flex items-start gap-3 rounded-xl border px-4 py-3 text-sm shadow-xl ${
                  toast.type === 'success'
                    ? 'border-emerald-500/40 bg-slate-900 text-emerald-200'
                    : 'border-rose-500/40 bg-slate-900 text-rose-200'
                }`}
              >
                <span className="flex-1">{toast.text}</span>
                <button onClick={() => setToast(null)} className="text-slate-400 hover:text-white cursor-pointer">
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>
          )}

          <main className="mx-auto w-full max-w-6xl flex-1 p-5 sm:p-8">
            {tab === 'overview' && (
              <OverviewView
                health={health}
                providers={providers}
                policy={primaryPolicy}
                runs={runs}
                onRunNow={handleRunNow}
                onNavigate={(next) => setTab(next as TabId)}
                onRefresh={refreshAll}
                busy={busy}
              />
            )}
            {tab === 'containers' && (
              <ContainersView
                containers={containers}
                policy={primaryPolicy}
                onRefresh={rescanContainers}
                onBackupSingle={handleBackupSingle}
                onTogglePolicyContainer={handleTogglePolicyContainer}
                onToast={showToast}
              />
            )}
            {tab === 'backups' && (
              <BackupsView onToast={showToast} onRefreshHost={refreshAll} />
            )}
            {tab === 'schedule' && (
              <ScheduleView
                policy={primaryPolicy}
                onSaved={refreshAll}
                onToast={showToast}
              />
            )}
            {tab === 'cloud' && (
              <CloudView
                health={health}
                providers={providers}
                onRefresh={refreshAll}
                onToast={showToast}
              />
            )}
            {tab === 'alerts' && (
              <AlertsLogsView onToast={showToast} onRefreshHealth={refreshAll} />
            )}
          </main>
        </div>
      </div>
    </div>
  );
}
