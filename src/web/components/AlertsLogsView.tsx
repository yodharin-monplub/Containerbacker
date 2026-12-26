import { useEffect, useState } from 'react';
import { BellRing, RefreshCw, Save, Send, Trash2 } from 'lucide-react';
import { api, formatDateTime, type ActivityLog, type DiscordSettings } from '../api';

interface AlertsLogsViewProps {
  onToast: (type: 'success' | 'error', text: string) => void;
  onRefreshHealth: () => Promise<void>;
}

const levelBadge: Record<string, string> = {
  info: 'bg-sky-500/15 text-sky-300 border-sky-500/30',
  warn: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
  error: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
};

export function AlertsLogsView({ onToast, onRefreshHealth }: AlertsLogsViewProps) {
  const [settings, setSettings] = useState<DiscordSettings | null>(null);
  const [botTokenInput, setBotTokenInput] = useState('');
  const [targetType, setTargetType] = useState<'channel' | 'dm'>('channel');
  const [targetIdInput, setTargetIdInput] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [notifyOnSuccess, setNotifyOnSuccess] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);

  const [logs, setLogs] = useState<ActivityLog[]>([]);
  const [levelFilter, setLevelFilter] = useState<string>('');

  const loadAll = async (level = levelFilter) => {
    try {
      const [discordRes, logsRes] = await Promise.all([api.discordSettings(), api.logs(level || undefined)]);
      setSettings(discordRes);
      setTargetType(discordRes.targetType);
      setTargetIdInput(discordRes.targetId ?? '');
      setEnabled(discordRes.enabled);
      setNotifyOnSuccess(discordRes.notifyOnSuccess);
      setLogs(logsRes.logs);
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    void loadAll();
  }, [levelFilter]);

  const handleSave = async () => {
    setSaving(true);
    try {
      const body: {
        botToken?: string;
        targetType: 'channel' | 'dm';
        targetId?: string | null;
        enabled: boolean;
        notifyOnSuccess: boolean;
      } = {
        targetType,
        targetId: targetIdInput.trim() || null,
        enabled,
        notifyOnSuccess,
      };
      if (botTokenInput.trim()) {
        body.botToken = botTokenInput.trim();
      }
      const updated = await api.saveDiscordSettings(body);
      setSettings(updated);
      setBotTokenInput('');
      setTargetType(updated.targetType);
      setTargetIdInput(updated.targetId ?? '');
      await onRefreshHealth();
      await loadAll();
      onToast('success', 'Discord bot notification settings saved.');
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleClearBotConfig = async () => {
    try {
      const updated = await api.saveDiscordSettings({
        botToken: null,
        targetId: null,
        enabled: false,
      });
      setSettings(updated);
      setBotTokenInput('');
      setTargetIdInput('');
      setEnabled(false);
      await onRefreshHealth();
      onToast('success', 'Discord bot configuration removed.');
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleTest = async () => {
    setTesting(true);
    try {
      await api.testDiscord({
        botToken: botTokenInput.trim() || undefined,
        targetType,
        targetId: targetIdInput.trim() || undefined,
      });
      await loadAll();
      onToast('success', 'Test notification delivered via Discord bot.');
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setTesting(false);
    }
  };

  const canTest =
    (Boolean(settings?.hasBotToken) || Boolean(botTokenInput.trim())) &&
    (Boolean(settings?.targetId) || Boolean(targetIdInput.trim()));

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold text-white">Discord Failure Alerts &amp; Logs</h2>
        <p className="text-sm text-slate-400">
          Use a Discord Bot to send rich embed alerts to a server channel or DM whenever export, checksum, OAuth refresh, or cloud upload fails.
        </p>
      </div>

      <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-5 space-y-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-white">
            <BellRing className="h-4 w-4 text-indigo-400" />
            <h3 className="text-sm font-semibold">Discord Bot Configuration</h3>
          </div>
          {(settings?.hasBotToken || settings?.targetId) && (
            <button
              onClick={() => void handleClearBotConfig()}
              className="inline-flex items-center gap-1 rounded-md border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-xs text-rose-300 hover:bg-rose-500/20 cursor-pointer"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Remove Bot Config
            </button>
          )}
        </div>

        {settings?.maskedBotToken && (
          <div className="rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-xs text-slate-400">
            Saved bot token (encrypted at rest):{' '}
            <span className="font-mono text-emerald-300">{settings.maskedBotToken}</span>
          </div>
        )}

        <label className="block space-y-1">
          <span className="text-xs text-slate-400">
            {settings?.hasBotToken
              ? 'Replace Discord Bot Token (leave blank to keep existing)'
              : 'Discord Bot Token'}
          </span>
          <input
            type="password"
            value={botTokenInput}
            onChange={(e) => setBotTokenInput(e.target.value)}
            placeholder="Paste bot token from Discord Developer Portal"
            className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
          />
        </label>

        <div className="grid gap-4 sm:grid-cols-2">
          <label className="block space-y-1">
            <span className="text-xs text-slate-400">Delivery Target</span>
            <select
              value={targetType}
              onChange={(e) => setTargetType(e.target.value as 'channel' | 'dm')}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-sky-500 focus:outline-none"
            >
              <option value="channel">Server Channel (Channel ID)</option>
              <option value="dm">Direct Message (User ID)</option>
            </select>
          </label>

          <label className="block space-y-1">
            <span className="text-xs text-slate-400">
              {targetType === 'dm' ? 'Discord User ID' : 'Discord Channel ID'}
            </span>
            <input
              type="text"
              value={targetIdInput}
              onChange={(e) => setTargetIdInput(e.target.value)}
              placeholder="e.g. 123456789012345678"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm text-white placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
            />
          </label>
        </div>

        <p className="text-xs text-slate-400">
          Enable <span className="text-slate-200">Developer Mode</span> in Discord (Settings → Advanced), then right-click a{' '}
          {targetType === 'dm' ? 'user' : 'channel'} and choose <span className="text-slate-200">Copy ID</span>.
          {targetType === 'channel'
            ? ' Invite the bot to the server with View Channel, Send Messages, and Embed Links permissions.'
            : ' The bot and recipient must share at least one mutual server with DMs allowed.'}
        </p>

        <div className="flex flex-wrap gap-6 text-sm text-slate-200">
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
              className="h-4 w-4 accent-sky-500"
            />
            Enable failure alerts (recommended)
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={notifyOnSuccess}
              onChange={(e) => setNotifyOnSuccess(e.target.checked)}
              className="h-4 w-4 accent-sky-500"
            />
            Also send summary on healthy runs
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <button
            disabled={saving}
            onClick={() => void handleSave()}
            className="inline-flex items-center gap-2 rounded-lg bg-sky-500 px-4 py-2 text-sm font-medium text-slate-950 hover:bg-sky-400 disabled:opacity-50 cursor-pointer"
          >
            <Save className="h-4 w-4" />
            {saving ? 'Saving...' : 'Save Settings'}
          </button>
          <button
            disabled={testing || !canTest}
            onClick={() => void handleTest()}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-sm text-slate-200 hover:bg-slate-700 disabled:opacity-40 cursor-pointer"
          >
            <Send className="h-4 w-4" />
            {testing ? 'Sending...' : 'Send Test Notification'}
          </button>
        </div>
      </div>

      <div className="rounded-xl border border-slate-800 bg-slate-900/60">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 px-5 py-3.5">
          <h3 className="text-sm font-semibold text-white">Activity Logs</h3>
          <div className="flex items-center gap-2">
            <select
              value={levelFilter}
              onChange={(e) => setLevelFilter(e.target.value)}
              className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-200"
            >
              <option value="">All levels</option>
              <option value="info">Info</option>
              <option value="warn">Warning</option>
              <option value="error">Error</option>
            </select>
            <button
              onClick={() => void loadAll()}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs text-slate-200 hover:bg-slate-700 cursor-pointer"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Refresh
            </button>
          </div>
        </div>
        <div className="max-h-[420px] overflow-y-auto divide-y divide-slate-800/70">
          {logs.length === 0 ? (
            <div className="px-5 py-10 text-center text-sm text-slate-400">
              No activity logs yet.
            </div>
          ) : (
            logs.map((log) => (
              <div key={log.id} className="flex items-start gap-3 px-5 py-3 text-xs">
                <span
                  className={`mt-0.5 shrink-0 rounded border px-1.5 py-0.5 font-mono uppercase ${
                    levelBadge[log.level] || levelBadge.info
                  }`}
                >
                  {log.level}
                </span>
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="text-slate-200 break-words">{log.message}</div>
                  <div className="text-[11px] text-slate-500">
                    {log.category} · {formatDateTime(log.createdAt)}
                  </div>
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
