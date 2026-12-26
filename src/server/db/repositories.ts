import type { SqliteDb } from './index.js';
import { redactSecrets } from '../crypto.js';

export type CloudProviderId = 'google_drive' | 'onedrive';

export interface CloudConnectionRow {
  provider: CloudProviderId;
  account_email: string | null;
  account_name: string | null;
  access_token_enc: string | null;
  refresh_token_enc: string | null;
  token_expires_at: string | null;
  folder_id: string | null;
  folder_name: string | null;
  folder_path: string | null;
  connected_at: string;
  updated_at: string;
  last_error: string | null;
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
  createdAt: string;
  updatedAt: string;
}

interface BackupPolicyDbRow {
  id: number;
  name: string;
  enabled: number;
  paused: number;
  selection_mode: 'all' | 'selected';
  include_stopped: number;
  auto_include_new: number;
  container_names_json: string;
  targets_json: string;
  interval_hours: number;
  anchor_time: string;
  timezone: string;
  retention_hours: number;
  min_backups_to_keep: number;
  last_run_at: string | null;
  next_run_at: string | null;
  created_at: string;
  updated_at: string;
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

export interface SnapshotUploadRecord {
  id: number;
  snapshotId: number;
  provider: CloudProviderId;
  status: 'pending' | 'uploading' | 'success' | 'failed' | 'pruned';
  remoteFolderId: string | null;
  remoteFolderPath: string | null;
  remoteFiles: Record<string, { id: string; size?: number }> | null;
  bytesUploaded: number;
  errorStage: string | null;
  errorMessage: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface BackupSnapshotRecord {
  id: number;
  runId: number | null;
  policyId: number | null;
  containerId: string;
  containerName: string;
  imageRef: string;
  imageId: string;
  snapshotName: string;
  archiveSizeBytes: number;
  sha256Archive: string | null;
  sha256Manifest: string | null;
  manifestJson: string | null;
  status: 'running' | 'success' | 'partial' | 'failed' | 'pruned';
  errorMessage: string | null;
  createdAt: string;
  expiresAt: string | null;
  prunedAt: string | null;
  uploads: SnapshotUploadRecord[];
}

export interface ActivityLogRecord {
  id: number;
  level: 'info' | 'warn' | 'error';
  category: string;
  message: string;
  details: Record<string, unknown> | null;
  createdAt: string;
}

export interface NotificationSettingsRow {
  id: number;
  discord_enabled: number;
  discord_bot_token_enc: string | null;
  discord_target_type: 'channel' | 'dm';
  discord_target_id: string | null;
  notify_on_success: number;
  updated_at: string;
}

function safeJsonParse<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mapPolicy(row: BackupPolicyDbRow): BackupPolicy {
  return {
    id: row.id,
    name: row.name,
    enabled: Boolean(row.enabled),
    paused: Boolean(row.paused),
    selectionMode: row.selection_mode,
    includeStopped: Boolean(row.include_stopped),
    autoIncludeNew: Boolean(row.auto_include_new),
    containerNames: safeJsonParse<string[]>(row.container_names_json, []),
    targets: safeJsonParse<CloudProviderId[]>(row.targets_json, []),
    intervalHours: row.interval_hours,
    anchorTime: row.anchor_time,
    timezone: row.timezone,
    retentionHours: row.retention_hours,
    minBackupsToKeep: row.min_backups_to_keep,
    lastRunAt: row.last_run_at,
    nextRunAt: row.next_run_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class Repository {
  constructor(private readonly db: SqliteDb) {}

  // ---- Activity Logs ----
  log(
    level: 'info' | 'warn' | 'error',
    category: string,
    message: string,
    details?: Record<string, unknown>,
  ): void {
    const safeMsg = redactSecrets(message).slice(0, 2000);
    const safeDetails = details ? redactSecrets(JSON.stringify(details)).slice(0, 8000) : null;
    this.db
      .prepare(
        `INSERT INTO activity_logs (level, category, message, details_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(level, category, safeMsg, safeDetails, new Date().toISOString());
  }

  listLogs(opts?: { level?: string; category?: string; limit?: number }): ActivityLogRecord[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (opts?.level) {
      clauses.push('level = ?');
      params.push(opts.level);
    }
    if (opts?.category) {
      clauses.push('category = ?');
      params.push(opts.category);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(Math.max(opts?.limit ?? 150, 1), 500);
    params.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM activity_logs ${where} ORDER BY id DESC LIMIT ?`)
      .all(...params) as Array<{
      id: number;
      level: 'info' | 'warn' | 'error';
      category: string;
      message: string;
      details_json: string | null;
      created_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      level: r.level,
      category: r.category,
      message: r.message,
      details: safeJsonParse<Record<string, unknown> | null>(r.details_json, null),
      createdAt: r.created_at,
    }));
  }

  // ---- Cloud Connections ----
  getCloudConnection(provider: CloudProviderId): CloudConnectionRow | null {
    const row = this.db
      .prepare('SELECT * FROM cloud_connections WHERE provider = ?')
      .get(provider) as CloudConnectionRow | undefined;
    return row ?? null;
  }

  listCloudConnections(): CloudConnectionRow[] {
    return this.db
      .prepare('SELECT * FROM cloud_connections ORDER BY provider ASC')
      .all() as CloudConnectionRow[];
  }

  upsertCloudConnection(input: {
    provider: CloudProviderId;
    accountEmail: string | null;
    accountName: string | null;
    accessTokenEnc: string;
    refreshTokenEnc: string | null;
    tokenExpiresAt: string | null;
    folderId?: string | null;
    folderName?: string | null;
    folderPath?: string | null;
  }): void {
    const existing = this.getCloudConnection(input.provider);
    const now = new Date().toISOString();
    const refreshTokenEnc = input.refreshTokenEnc ?? existing?.refresh_token_enc ?? null;
    const folderId = input.folderId !== undefined ? input.folderId : (existing?.folder_id ?? null);
    const folderName =
      input.folderName !== undefined ? input.folderName : (existing?.folder_name ?? null);
    const folderPath =
      input.folderPath !== undefined ? input.folderPath : (existing?.folder_path ?? null);

    this.db
      .prepare(
        `INSERT INTO cloud_connections (
          provider, account_email, account_name, access_token_enc, refresh_token_enc,
          token_expires_at, folder_id, folder_name, folder_path, connected_at, updated_at, last_error
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
        ON CONFLICT(provider) DO UPDATE SET
          account_email = excluded.account_email,
          account_name = excluded.account_name,
          access_token_enc = excluded.access_token_enc,
          refresh_token_enc = excluded.refresh_token_enc,
          token_expires_at = excluded.token_expires_at,
          folder_id = excluded.folder_id,
          folder_name = excluded.folder_name,
          folder_path = excluded.folder_path,
          updated_at = excluded.updated_at,
          last_error = NULL`,
      )
      .run(
        input.provider,
        input.accountEmail,
        input.accountName,
        input.accessTokenEnc,
        refreshTokenEnc,
        input.tokenExpiresAt,
        folderId,
        folderName,
        folderPath,
        existing?.connected_at ?? now,
        now,
      );
  }

  updateCloudTokens(
    provider: CloudProviderId,
    accessTokenEnc: string,
    refreshTokenEnc: string | null,
    tokenExpiresAt: string | null,
  ): void {
    const now = new Date().toISOString();
    if (refreshTokenEnc) {
      this.db
        .prepare(
          `UPDATE cloud_connections
           SET access_token_enc = ?, refresh_token_enc = ?, token_expires_at = ?, updated_at = ?, last_error = NULL
           WHERE provider = ?`,
        )
        .run(accessTokenEnc, refreshTokenEnc, tokenExpiresAt, now, provider);
    } else {
      this.db
        .prepare(
          `UPDATE cloud_connections
           SET access_token_enc = ?, token_expires_at = ?, updated_at = ?, last_error = NULL
           WHERE provider = ?`,
        )
        .run(accessTokenEnc, tokenExpiresAt, now, provider);
    }
  }

  setCloudConnectionError(provider: CloudProviderId, error: string | null): void {
    this.db
      .prepare('UPDATE cloud_connections SET last_error = ?, updated_at = ? WHERE provider = ?')
      .run(error ? redactSecrets(error).slice(0, 1000) : null, new Date().toISOString(), provider);
  }

  setCloudFolder(
    provider: CloudProviderId,
    folder: { id: string; name: string; path: string },
  ): void {
    this.db
      .prepare(
        `UPDATE cloud_connections SET folder_id = ?, folder_name = ?, folder_path = ?, updated_at = ?
         WHERE provider = ?`,
      )
      .run(folder.id, folder.name, folder.path, new Date().toISOString(), provider);
  }

  deleteCloudConnection(provider: CloudProviderId): void {
    this.db.prepare('DELETE FROM cloud_connections WHERE provider = ?').run(provider);
  }

  // ---- Backup Policies ----
  listPolicies(): BackupPolicy[] {
    const rows = this.db
      .prepare('SELECT * FROM backup_policies ORDER BY id ASC')
      .all() as BackupPolicyDbRow[];
    return rows.map(mapPolicy);
  }

  getPolicy(id: number): BackupPolicy | null {
    const row = this.db
      .prepare('SELECT * FROM backup_policies WHERE id = ?')
      .get(id) as BackupPolicyDbRow | undefined;
    return row ? mapPolicy(row) : null;
  }

  createPolicy(input: {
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
    nextRunAt: string | null;
  }): BackupPolicy {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `INSERT INTO backup_policies (
          name, enabled, paused, selection_mode, include_stopped, auto_include_new,
          container_names_json, targets_json, interval_hours, anchor_time, timezone,
          retention_hours, min_backups_to_keep, next_run_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.name,
        input.enabled ? 1 : 0,
        input.paused ? 1 : 0,
        input.selectionMode,
        input.includeStopped ? 1 : 0,
        input.autoIncludeNew ? 1 : 0,
        JSON.stringify(input.containerNames),
        JSON.stringify(input.targets),
        input.intervalHours,
        input.anchorTime,
        input.timezone,
        input.retentionHours,
        input.minBackupsToKeep,
        input.nextRunAt,
        now,
        now,
      );
    return this.getPolicy(Number(res.lastInsertRowid))!;
  }

  updatePolicy(
    id: number,
    patch: Partial<{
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
    }>,
  ): BackupPolicy | null {
    const existing = this.getPolicy(id);
    if (!existing) return null;
    const next = { ...existing, ...patch };
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE backup_policies SET
          name = ?, enabled = ?, paused = ?, selection_mode = ?, include_stopped = ?,
          auto_include_new = ?, container_names_json = ?, targets_json = ?,
          interval_hours = ?, anchor_time = ?, timezone = ?, retention_hours = ?,
          min_backups_to_keep = ?, last_run_at = ?, next_run_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        next.name,
        next.enabled ? 1 : 0,
        next.paused ? 1 : 0,
        next.selectionMode,
        next.includeStopped ? 1 : 0,
        next.autoIncludeNew ? 1 : 0,
        JSON.stringify(next.containerNames),
        JSON.stringify(next.targets),
        next.intervalHours,
        next.anchorTime,
        next.timezone,
        next.retentionHours,
        next.minBackupsToKeep,
        next.lastRunAt,
        next.nextRunAt,
        now,
        id,
      );
    return this.getPolicy(id);
  }

  deletePolicy(id: number): boolean {
    const res = this.db.prepare('DELETE FROM backup_policies WHERE id = ?').run(id);
    return res.changes > 0;
  }

  // ---- Backup Runs ----
  createRun(input: {
    policyId: number | null;
    trigger: 'scheduled' | 'manual' | 'single_container';
    totalContainers: number;
    status?: 'running' | 'skipped';
    summary?: Record<string, unknown>;
  }): number {
    const now = new Date().toISOString();
    const status = input.status ?? 'running';
    const res = this.db
      .prepare(
        `INSERT INTO backup_runs (
          policy_id, trigger, status, started_at, finished_at, total_containers, summary_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.policyId,
        input.trigger,
        status,
        now,
        status === 'skipped' ? now : null,
        input.totalContainers,
        input.summary ? JSON.stringify(input.summary) : null,
      );
    return Number(res.lastInsertRowid);
  }

  finishRun(
    id: number,
    input: {
      status: 'success' | 'partial' | 'failed' | 'skipped';
      totalContainers?: number;
      succeededContainers: number;
      failedContainers: number;
      summary?: Record<string, unknown>;
    },
  ): void {
    const now = new Date().toISOString();
    if (input.totalContainers !== undefined) {
      this.db
        .prepare(
          `UPDATE backup_runs SET status = ?, finished_at = ?, total_containers = ?,
           succeeded_containers = ?, failed_containers = ?, summary_json = ?
           WHERE id = ?`,
        )
        .run(
          input.status,
          now,
          input.totalContainers,
          input.succeededContainers,
          input.failedContainers,
          input.summary ? redactSecrets(JSON.stringify(input.summary)) : null,
          id,
        );
    } else {
      this.db
        .prepare(
          `UPDATE backup_runs SET status = ?, finished_at = ?,
           succeeded_containers = ?, failed_containers = ?, summary_json = ?
           WHERE id = ?`,
        )
        .run(
          input.status,
          now,
          input.succeededContainers,
          input.failedContainers,
          input.summary ? redactSecrets(JSON.stringify(input.summary)) : null,
          id,
        );
    }
  }

  listRuns(limit = 50): BackupRunRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM backup_runs ORDER BY id DESC LIMIT ?')
      .all(Math.min(Math.max(limit, 1), 200)) as Array<{
      id: number;
      policy_id: number | null;
      trigger: 'scheduled' | 'manual' | 'single_container';
      status: 'running' | 'success' | 'partial' | 'failed' | 'skipped';
      started_at: string;
      finished_at: string | null;
      total_containers: number;
      succeeded_containers: number;
      failed_containers: number;
      summary_json: string | null;
    }>;
    return rows.map((r) => ({
      id: r.id,
      policyId: r.policy_id,
      trigger: r.trigger,
      status: r.status,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      totalContainers: r.total_containers,
      succeededContainers: r.succeeded_containers,
      failedContainers: r.failed_containers,
      summary: safeJsonParse<Record<string, unknown> | null>(r.summary_json, null),
    }));
  }

  recoverStaleRuns(): number {
    const now = new Date().toISOString();
    const resRuns = this.db
      .prepare(
        `UPDATE backup_runs SET status = 'failed', finished_at = ?,
         summary_json = ? WHERE status = 'running'`,
      )
      .run(now, JSON.stringify({ error: 'Server restarted while backup run was in progress.' }));

    this.db
      .prepare(
        `UPDATE backup_snapshots SET status = 'failed', error_message = ? WHERE status = 'running'`,
      )
      .run('Server restarted while snapshot was in progress.');

    this.db
      .prepare(
        `UPDATE snapshot_uploads SET status = 'failed', finished_at = ?, error_stage = 'upload',
         error_message = ? WHERE status IN ('pending', 'uploading')`,
      )
      .run(now, 'Server restarted while upload was in progress.');

    return resRuns.changes;
  }

  // ---- Snapshots & Uploads ----
  createSnapshot(input: {
    runId: number | null;
    policyId: number | null;
    containerId: string;
    containerName: string;
    imageRef: string;
    imageId: string;
    snapshotName: string;
    expiresAt: string | null;
  }): number {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `INSERT INTO backup_snapshots (
          run_id, policy_id, container_id, container_name, image_ref, image_id,
          snapshot_name, status, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?)`,
      )
      .run(
        input.runId,
        input.policyId,
        input.containerId,
        input.containerName,
        input.imageRef,
        input.imageId,
        input.snapshotName,
        now,
        input.expiresAt,
      );
    return Number(res.lastInsertRowid);
  }

  updateSnapshot(
    id: number,
    patch: Partial<{
      archiveSizeBytes: number;
      sha256Archive: string | null;
      sha256Manifest: string | null;
      manifestJson: string | null;
      status: 'running' | 'success' | 'partial' | 'failed' | 'pruned';
      errorMessage: string | null;
      prunedAt: string | null;
    }>,
  ): void {
    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.archiveSizeBytes !== undefined) {
      sets.push('archive_size_bytes = ?');
      params.push(patch.archiveSizeBytes);
    }
    if (patch.sha256Archive !== undefined) {
      sets.push('sha256_archive = ?');
      params.push(patch.sha256Archive);
    }
    if (patch.sha256Manifest !== undefined) {
      sets.push('sha256_manifest = ?');
      params.push(patch.sha256Manifest);
    }
    if (patch.manifestJson !== undefined) {
      sets.push('manifest_json = ?');
      params.push(patch.manifestJson);
    }
    if (patch.status !== undefined) {
      sets.push('status = ?');
      params.push(patch.status);
    }
    if (patch.errorMessage !== undefined) {
      sets.push('error_message = ?');
      params.push(patch.errorMessage ? redactSecrets(patch.errorMessage).slice(0, 2000) : null);
    }
    if (patch.prunedAt !== undefined) {
      sets.push('pruned_at = ?');
      params.push(patch.prunedAt);
    }
    if (sets.length === 0) return;
    params.push(id);
    this.db.prepare(`UPDATE backup_snapshots SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  }

  createUpload(snapshotId: number, provider: CloudProviderId): number {
    const res = this.db
      .prepare(
        `INSERT INTO snapshot_uploads (snapshot_id, provider, status, started_at)
         VALUES (?, ?, 'uploading', ?)`,
      )
      .run(snapshotId, provider, new Date().toISOString());
    return Number(res.lastInsertRowid);
  }

  finishUpload(
    id: number,
    input: {
      status: 'success' | 'failed' | 'pruned';
      remoteFolderId?: string | null;
      remoteFolderPath?: string | null;
      remoteFiles?: Record<string, { id: string; size?: number }> | null;
      bytesUploaded?: number;
      errorStage?: string | null;
      errorMessage?: string | null;
    },
  ): void {
    this.db
      .prepare(
        `UPDATE snapshot_uploads SET
          status = ?, remote_folder_id = COALESCE(?, remote_folder_id),
          remote_folder_path = COALESCE(?, remote_folder_path),
          remote_files_json = COALESCE(?, remote_files_json),
          bytes_uploaded = COALESCE(?, bytes_uploaded),
          error_stage = ?, error_message = ?, finished_at = ?
         WHERE id = ?`,
      )
      .run(
        input.status,
        input.remoteFolderId ?? null,
        input.remoteFolderPath ?? null,
        input.remoteFiles ? JSON.stringify(input.remoteFiles) : null,
        input.bytesUploaded ?? null,
        input.errorStage ?? null,
        input.errorMessage ? redactSecrets(input.errorMessage).slice(0, 2000) : null,
        new Date().toISOString(),
        id,
      );
  }

  markUploadPruned(id: number): void {
    this.db
      .prepare(`UPDATE snapshot_uploads SET status = 'pruned', finished_at = ? WHERE id = ?`)
      .run(new Date().toISOString(), id);
  }

  listSnapshots(opts?: {
    limit?: number;
    containerName?: string;
    includePruned?: boolean;
  }): BackupSnapshotRecord[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (opts?.containerName) {
      clauses.push('container_name = ?');
      params.push(opts.containerName);
    }
    if (!opts?.includePruned) {
      clauses.push("status != 'pruned'");
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(Math.max(opts?.limit ?? 150, 1), 500);
    params.push(limit);

    const rows = this.db
      .prepare(`SELECT * FROM backup_snapshots ${where} ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(...params) as Array<{
      id: number;
      run_id: number | null;
      policy_id: number | null;
      container_id: string;
      container_name: string;
      image_ref: string;
      image_id: string;
      snapshot_name: string;
      archive_size_bytes: number;
      sha256_archive: string | null;
      sha256_manifest: string | null;
      manifest_json: string | null;
      status: 'running' | 'success' | 'partial' | 'failed' | 'pruned';
      error_message: string | null;
      created_at: string;
      expires_at: string | null;
      pruned_at: string | null;
    }>;

    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const placeholders = ids.map(() => '?').join(',');
    const uploadRows = this.db
      .prepare(`SELECT * FROM snapshot_uploads WHERE snapshot_id IN (${placeholders}) ORDER BY id ASC`)
      .all(...ids) as Array<{
      id: number;
      snapshot_id: number;
      provider: CloudProviderId;
      status: 'pending' | 'uploading' | 'success' | 'failed' | 'pruned';
      remote_folder_id: string | null;
      remote_folder_path: string | null;
      remote_files_json: string | null;
      bytes_uploaded: number;
      error_stage: string | null;
      error_message: string | null;
      started_at: string;
      finished_at: string | null;
    }>;

    const uploadsBySnapshot = new Map<number, SnapshotUploadRecord[]>();
    for (const u of uploadRows) {
      const list = uploadsBySnapshot.get(u.snapshot_id) ?? [];
      list.push({
        id: u.id,
        snapshotId: u.snapshot_id,
        provider: u.provider,
        status: u.status,
        remoteFolderId: u.remote_folder_id,
        remoteFolderPath: u.remote_folder_path,
        remoteFiles: safeJsonParse<Record<string, { id: string; size?: number }> | null>(
          u.remote_files_json,
          null,
        ),
        bytesUploaded: u.bytes_uploaded,
        errorStage: u.error_stage,
        errorMessage: u.error_message,
        startedAt: u.started_at,
        finishedAt: u.finished_at,
      });
      uploadsBySnapshot.set(u.snapshot_id, list);
    }

    return rows.map((r) => ({
      id: r.id,
      runId: r.run_id,
      policyId: r.policy_id,
      containerId: r.container_id,
      containerName: r.container_name,
      imageRef: r.image_ref,
      imageId: r.image_id,
      snapshotName: r.snapshot_name,
      archiveSizeBytes: r.archive_size_bytes,
      sha256Archive: r.sha256_archive,
      sha256Manifest: r.sha256_manifest,
      manifestJson: r.manifest_json,
      status: r.status,
      errorMessage: r.error_message,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
      prunedAt: r.pruned_at,
      uploads: uploadsBySnapshot.get(r.id) ?? [],
    }));
  }

  getSnapshotById(id: number): BackupSnapshotRecord | null {
    const row = this.db.prepare('SELECT * FROM backup_snapshots WHERE id = ?').get(id) as
      | { id: number }
      | undefined;
    if (!row) return null;
    const all = this.listSnapshots({ limit: 500, includePruned: true });
    return all.find((s) => s.id === id) ?? null;
  }

  getSnapshotByName(snapshotName: string): BackupSnapshotRecord | null {
    const row = this.db
      .prepare('SELECT id FROM backup_snapshots WHERE snapshot_name = ?')
      .get(snapshotName) as { id: number } | undefined;
    if (!row) return null;
    return this.getSnapshotById(row.id);
  }

  // ---- Notification Settings ----
  getNotificationSettings(): NotificationSettingsRow {
    const row = this.db
      .prepare('SELECT * FROM notification_settings WHERE id = 1')
      .get() as NotificationSettingsRow | undefined;
    if (row) return row;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO notification_settings (
          id, discord_enabled, discord_bot_token_enc, discord_target_type, discord_target_id, notify_on_success, updated_at
        ) VALUES (1, 0, NULL, 'channel', NULL, 0, ?)`,
      )
      .run(now);
    return {
      id: 1,
      discord_enabled: 0,
      discord_bot_token_enc: null,
      discord_target_type: 'channel',
      discord_target_id: null,
      notify_on_success: 0,
      updated_at: now,
    };
  }

  updateNotificationSettings(patch: {
    discordEnabled?: boolean;
    discordBotTokenEnc?: string | null;
    discordTargetType?: 'channel' | 'dm';
    discordTargetId?: string | null;
    notifyOnSuccess?: boolean;
  }): NotificationSettingsRow {
    const current = this.getNotificationSettings();
    const discordEnabled =
      patch.discordEnabled !== undefined ? (patch.discordEnabled ? 1 : 0) : current.discord_enabled;
    const discordBotTokenEnc =
      patch.discordBotTokenEnc !== undefined ? patch.discordBotTokenEnc : current.discord_bot_token_enc;
    const discordTargetType =
      patch.discordTargetType !== undefined ? patch.discordTargetType : current.discord_target_type;
    const discordTargetId =
      patch.discordTargetId !== undefined ? patch.discordTargetId : current.discord_target_id;
    const notifyOnSuccess =
      patch.notifyOnSuccess !== undefined
        ? patch.notifyOnSuccess
          ? 1
          : 0
        : current.notify_on_success;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE notification_settings
         SET discord_enabled = ?, discord_bot_token_enc = ?, discord_target_type = ?, discord_target_id = ?, notify_on_success = ?, updated_at = ?
         WHERE id = 1`,
      )
      .run(discordEnabled, discordBotTokenEnc, discordTargetType, discordTargetId, notifyOnSuccess, now);
    return this.getNotificationSettings();
  }
}
