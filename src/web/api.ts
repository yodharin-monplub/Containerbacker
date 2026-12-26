export type CloudProviderId = 'google_drive' | 'onedrive';

export interface HealthResponse {
  status: string;
  time: string;
  docker: {
    reachable: boolean;
    version: string | null;
    osType: string | null;
    architecture: string | null;
    containersTotal: number;
    containersRunning: number;
    containersStopped: number;
    error: string | null;
  };
  authRequired: boolean;
  config: {
    encryptionKeyConfigured: boolean;
    encryptionKeyError: string | null;
    googleConfigured: boolean;
    onedriveConfigured: boolean;
    googleRedirectUri: string;
    onedriveRedirectUri: string;
    defaultTimezone: string;
    backupTempDir: string;
    dockerHost: string;
  };
  connections: {
    google_drive: boolean;
    onedrive: boolean;
  };
  discord: {
    configured: boolean;
    enabled: boolean;
  };
  activePolicyIds: number[];
}

export interface ContainerSummary {
  id: string;
  shortId: string;
  name: string;
  state: string;
  status: string;
  createdAt: string;
  imageRef: string;
  imageId: string;
  imageTags: string[];
  imageDigests: string[];
  ports: Array<{ containerPort: string; hostIp: string; hostPort: string }>;
  mounts: Array<{ type: string; name?: string; source: string; destination: string; rw: boolean }>;
  networks: string[];
  restartPolicy: { name: string; maximumRetryCount: number };
  composeProject: string | null;
  composeService: string | null;
  labels: Record<string, string>;
}

export interface ProviderStatus {
  id: CloudProviderId;
  displayName: string;
  envConfigured: boolean;
  connected: boolean;
  accountEmail: string | null;
  accountName: string | null;
  folderId: string | null;
  folderName: string | null;
  folderPath: string | null;
  connectedAt: string | null;
  tokenExpiresAt: string | null;
  lastError: string | null;
  redirectUri: string;
}

export interface RemoteFolder {
  id: string;
  name: string;
  path: string;
}

export interface BackupPolicy {
  id: number;
  name: string;
  enabled: boolean;
  paused: boolean;
  selectionMode: 'all' | 'selected';
  includeStopped: boolean;
  autoIncludeNew: boolean;
  containerNames: string[];
  targets: CloudProviderId[];
  intervalHours: number;
  anchorTime: string;
  timezone: string;
  retentionHours: number;
  minBackupsToKeep: number;
  lastRunAt: string | null;
  nextRunAt: string | null;
  isRunning?: boolean;
}

export interface BackupRunRecord {
  id: number;
  policyId: number | null;
  trigger: 'scheduled' | 'manual' | 'single_container';
  status: 'running' | 'success' | 'partial' | 'failed' | 'skipped';
  startedAt: string;
  finishedAt: string | null;
  totalContainers: number;
  succeededContainers: number;
  failedContainers: number;
  summary: Record<string, unknown> | null;
}

export interface LocalBackupItem {
  id: number;
  snapshotName: string;
  containerId: string;
  containerName: string;
  imageRef: string;
  imageId: string;
  archiveSizeBytes: number;
  sha256Archive: string | null;
  sha256Manifest: string | null;
  status: string;
  errorMessage: string | null;
  createdAt: string;
  expiresAt: string | null;
  uploads: Array<{
    provider: CloudProviderId;
    status: string;
    remoteFolderId: string | null;
    remoteFolderPath: string | null;
    bytesUploaded: number;
    errorStage: string | null;
    errorMessage: string | null;
  }>;
}

export interface RemoteBackupItem {
  provider: CloudProviderId;
  folderId: string;
  folderName: string;
  folderPath: string;
  createdAt: string | null;
  archiveSizeBytes: number;
  containerName: string | null;
  imageRef: string | null;
  hasManifest: boolean;
  hasArchive: boolean;
  hasChecksums: boolean;
}

export interface RestorePreview {
  containerName: string;
  imageRef: string;
  imageId: string;
  portBindings: Record<string, Array<{ hostIp: string; hostPort: string }>>;
  mounts: Array<{ type: string; source: string; destination: string; rw: boolean }>;
  networks: Array<{ name: string }>;
  restartPolicy: { name: string; maximumRetryCount: number };
  env: Array<{ key: string; value: string; sensitive: boolean }>;
  entrypoint: string[] | null;
  cmd: string[] | null;
  workingDir: string;
  conflicts: Array<{ type: 'name' | 'port'; message: string; port?: string }>;
  warnings: Array<{ type: string; message: string }>;
}

export interface DiscordSettings {
  isConfigured: boolean;
  hasBotToken: boolean;
  maskedBotToken: string | null;
  targetType: 'channel' | 'dm';
  targetId: string | null;
  enabled: boolean;
  notifyOnSuccess: boolean;
  updatedAt: string;
}

export interface ActivityLog {
  id: number;
  level: 'info' | 'warn' | 'error';
  category: string;
  message: string;
  details: Record<string, unknown> | null;
  createdAt: string;
}

const TOKEN_STORAGE_KEY = 'containerbacker_access_token';

export function getStoredAccessToken(): string {
  return localStorage.getItem(TOKEN_STORAGE_KEY) ?? '';
}

export function setStoredAccessToken(token: string): void {
  if (token) localStorage.setItem(TOKEN_STORAGE_KEY, token);
  else localStorage.removeItem(TOKEN_STORAGE_KEY);
}

async function apiRequest<T>(url: string, init?: RequestInit): Promise<T> {
  const token = getStoredAccessToken();
  const headers: Record<string, string> = {
    ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
    ...(init?.headers as Record<string, string> | undefined),
  };
  if (token) {
    headers['X-Access-Token'] = token;
  }

  const res = await fetch(url, { cache: 'no-store', ...init, headers });
  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text };
    }
  }
  if (!res.ok) {
    const errMsg =
      data && typeof data === 'object' && 'error' in data
        ? String((data as { error: unknown }).error)
        : `Request failed (${res.status})`;
    const err = new Error(errMsg) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return data as T;
}

export const api = {
  health: () => apiRequest<HealthResponse>('/api/health'),
  containers: () => apiRequest<{ containers: ContainerSummary[] }>('/api/containers'),
  containerManifest: (id: string) =>
    apiRequest<{
      manifest: Record<string, unknown>;
      envPreview: Array<{ key: string; value: string; sensitive: boolean }>;
    }>(`/api/containers/${encodeURIComponent(id)}/manifest`),
  providers: () => apiRequest<{ providers: ProviderStatus[] }>('/api/auth/providers'),
  startOAuth: (provider: CloudProviderId) => {
    const slug = provider === 'google_drive' ? 'google' : 'onedrive';
    return apiRequest<{ authUrl: string }>(`/api/auth/${slug}/start`, { method: 'POST' });
  },
  disconnectProvider: (provider: CloudProviderId) =>
    apiRequest<{ ok: boolean }>(`/api/auth/${provider}/disconnect`, { method: 'POST' }),
  listFolders: (provider: CloudProviderId, parentId = 'root') =>
    apiRequest<{ folders: RemoteFolder[] }>(
      `/api/auth/${provider}/folders?parentId=${encodeURIComponent(parentId)}`,
    ),
  createFolder: (provider: CloudProviderId, name: string, parentId = 'root') =>
    apiRequest<{ folder: RemoteFolder }>(`/api/auth/${provider}/folders`, {
      method: 'POST',
      body: JSON.stringify({ name, parentId }),
    }),
  selectFolder: (provider: CloudProviderId, folder: RemoteFolder) =>
    apiRequest<{ ok: boolean }>(`/api/auth/${provider}/folder`, {
      method: 'PUT',
      body: JSON.stringify(folder),
    }),
  policies: () => apiRequest<{ policies: BackupPolicy[] }>('/api/policies'),
  updatePolicy: (id: number, patch: Partial<BackupPolicy>) =>
    apiRequest<{ policy: BackupPolicy }>(`/api/policies/${id}`, {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),
  pausePolicy: (id: number) =>
    apiRequest<{ policy: BackupPolicy }>(`/api/policies/${id}/pause`, { method: 'POST' }),
  resumePolicy: (id: number) =>
    apiRequest<{ policy: BackupPolicy }>(`/api/policies/${id}/resume`, { method: 'POST' }),
  runPolicyNow: (id: number, containerIds?: string[]) =>
    apiRequest<{ accepted?: boolean; message?: string }>(`/api/policies/${id}/run`, {
      method: 'POST',
      body: JSON.stringify({ containerIds }),
    }),
  previewSchedule: (input: { intervalHours: number; anchorTime: string; timezone: string; count?: number }) =>
    apiRequest<{ upcomingRuns: string[] }>('/api/policies/preview-schedule', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  runs: () => apiRequest<{ runs: BackupRunRecord[] }>('/api/runs'),
  localBackups: () => apiRequest<{ source: 'local'; backups: LocalBackupItem[] }>('/api/backups?source=local'),
  remoteBackups: (provider: CloudProviderId) =>
    apiRequest<{ source: CloudProviderId; folder: RemoteFolder; backups: RemoteBackupItem[] }>(
      `/api/backups?source=${provider}`,
    ),
  previewRestore: (body: {
    source: 'local' | CloudProviderId;
    snapshotId?: number;
    snapshotName?: string;
    remoteFolderId?: string;
  }) =>
    apiRequest<{ preview: RestorePreview; provider: CloudProviderId; remoteFolderId: string }>(
      '/api/backups/preview-restore',
      { method: 'POST', body: JSON.stringify(body) },
    ),
  executeRestore: (body: {
    source: 'local' | CloudProviderId;
    snapshotId?: number;
    snapshotName?: string;
    remoteFolderId?: string;
    conflictStrategy: 'abort' | 'replace' | 'copy';
    containerNameOverride?: string;
    startAfterCreate: boolean;
  }) =>
    apiRequest<{
      result: {
        containerId: string;
        containerName: string;
        imageRef: string;
        started: boolean;
        warnings: string[];
      };
    }>('/api/backups/restore', { method: 'POST', body: JSON.stringify(body) }),
  pruneNow: (policyId?: number) =>
    apiRequest<{
      result: {
        checkedSnapshots: number;
        prunedSnapshots: number;
        remoteDeletesAttempted: number;
        remoteDeletesSucceeded: number;
        errors: string[];
      };
    }>('/api/retention/prune', { method: 'POST', body: JSON.stringify({ policyId }) }),
  discordSettings: () => apiRequest<DiscordSettings>('/api/notifications/discord'),
  saveDiscordSettings: (body: {
    botToken?: string | null;
    targetType?: 'channel' | 'dm';
    targetId?: string | null;
    enabled?: boolean;
    notifyOnSuccess?: boolean;
  }) =>
    apiRequest<DiscordSettings>('/api/notifications/discord', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  testDiscord: (body?: { botToken?: string; targetType?: 'channel' | 'dm'; targetId?: string }) =>
    apiRequest<{ ok: boolean; message: string }>('/api/notifications/discord/test', {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
    }),
  logs: (level?: string) =>
    apiRequest<{ logs: ActivityLog[] }>(`/api/logs${level ? `?level=${encodeURIComponent(level)}` : ''}`),
};

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(idx === 0 ? 0 : 2)} ${units[idx]}`;
}

export function formatDateTime(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString();
}
