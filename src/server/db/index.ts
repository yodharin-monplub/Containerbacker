import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig } from '../config.js';
import {
  encryptSecret,
  isValidDiscordBotToken,
  isValidDiscordSnowflake,
} from '../crypto.js';

export type SqliteDb = Database.Database;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS cloud_connections (
  provider TEXT PRIMARY KEY CHECK (provider IN ('google_drive', 'onedrive')),
  account_email TEXT,
  account_name TEXT,
  access_token_enc TEXT,
  refresh_token_enc TEXT,
  token_expires_at TEXT,
  folder_id TEXT,
  folder_name TEXT,
  folder_path TEXT,
  connected_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_error TEXT
);

CREATE TABLE IF NOT EXISTS backup_policies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  paused INTEGER NOT NULL DEFAULT 0,
  selection_mode TEXT NOT NULL DEFAULT 'all' CHECK (selection_mode IN ('all', 'selected')),
  include_stopped INTEGER NOT NULL DEFAULT 1,
  auto_include_new INTEGER NOT NULL DEFAULT 1,
  container_names_json TEXT NOT NULL DEFAULT '[]',
  targets_json TEXT NOT NULL DEFAULT '["google_drive","onedrive"]',
  interval_hours INTEGER NOT NULL DEFAULT 6,
  anchor_time TEXT NOT NULL DEFAULT '02:00',
  timezone TEXT NOT NULL DEFAULT 'UTC',
  retention_hours INTEGER NOT NULL DEFAULT 168,
  min_backups_to_keep INTEGER NOT NULL DEFAULT 1,
  last_run_at TEXT,
  next_run_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS backup_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  policy_id INTEGER REFERENCES backup_policies(id) ON DELETE SET NULL,
  trigger TEXT NOT NULL CHECK (trigger IN ('scheduled', 'manual', 'single_container')),
  status TEXT NOT NULL CHECK (status IN ('running', 'success', 'partial', 'failed', 'skipped')),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  total_containers INTEGER NOT NULL DEFAULT 0,
  succeeded_containers INTEGER NOT NULL DEFAULT 0,
  failed_containers INTEGER NOT NULL DEFAULT 0,
  summary_json TEXT
);

CREATE TABLE IF NOT EXISTS backup_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER REFERENCES backup_runs(id) ON DELETE SET NULL,
  policy_id INTEGER REFERENCES backup_policies(id) ON DELETE SET NULL,
  container_id TEXT NOT NULL,
  container_name TEXT NOT NULL,
  image_ref TEXT NOT NULL,
  image_id TEXT NOT NULL,
  snapshot_name TEXT NOT NULL UNIQUE,
  archive_size_bytes INTEGER NOT NULL DEFAULT 0,
  sha256_archive TEXT,
  sha256_manifest TEXT,
  manifest_json TEXT,
  status TEXT NOT NULL CHECK (status IN ('running', 'success', 'partial', 'failed', 'pruned')),
  error_message TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  pruned_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_snapshots_container_created
  ON backup_snapshots(container_name, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_snapshots_status_expires
  ON backup_snapshots(status, expires_at);

CREATE TABLE IF NOT EXISTS snapshot_uploads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  snapshot_id INTEGER NOT NULL REFERENCES backup_snapshots(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('google_drive', 'onedrive')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'uploading', 'success', 'failed', 'pruned')),
  remote_folder_id TEXT,
  remote_folder_path TEXT,
  remote_files_json TEXT,
  bytes_uploaded INTEGER NOT NULL DEFAULT 0,
  error_stage TEXT,
  error_message TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_uploads_snapshot
  ON snapshot_uploads(snapshot_id);

CREATE TABLE IF NOT EXISTS notification_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  discord_enabled INTEGER NOT NULL DEFAULT 0,
  discord_bot_token_enc TEXT,
  discord_target_type TEXT NOT NULL DEFAULT 'channel' CHECK (discord_target_type IN ('channel', 'dm')),
  discord_target_id TEXT,
  notify_on_success INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS activity_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  level TEXT NOT NULL CHECK (level IN ('info', 'warn', 'error')),
  category TEXT NOT NULL,
  message TEXT NOT NULL,
  details_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_activity_logs_created
  ON activity_logs(created_at DESC);
`;

export function openDatabase(dbPath: string): SqliteDb {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.exec(SCHEMA_SQL);

  // Idempotent migration for existing databases created before Discord Bot migration
  const cols = db
    .prepare("PRAGMA table_info('notification_settings')")
    .all() as Array<{ name: string }>;
  const colNames = new Set(cols.map((c) => c.name));
  if (!colNames.has('discord_bot_token_enc')) {
    db.exec('ALTER TABLE notification_settings ADD COLUMN discord_bot_token_enc TEXT');
  }
  if (!colNames.has('discord_target_type')) {
    db.exec(
      "ALTER TABLE notification_settings ADD COLUMN discord_target_type TEXT NOT NULL DEFAULT 'channel' CHECK (discord_target_type IN ('channel', 'dm'))",
    );
  }
  if (!colNames.has('discord_target_id')) {
    db.exec('ALTER TABLE notification_settings ADD COLUMN discord_target_id TEXT');
  }

  return db;
}

export function initializeDatabase(
  db: SqliteDb,
  config: Pick<AppConfig, 'defaultTimezone' | 'discordBootstrap' | 'encryptionKey'>,
  computeInitialNextRun: (params: {
    intervalHours: number;
    anchorTime: string;
    timezone: string;
    now: Date;
  }) => Date,
): void {
  const nowIso = new Date().toISOString();

  // Ensure notification_settings singleton row exists
  const existingNotif = db
    .prepare('SELECT id, discord_bot_token_enc FROM notification_settings WHERE id = 1')
    .get() as { id: number; discord_bot_token_enc: string | null } | undefined;

  const bs = config.discordBootstrap;
  const bootstrapTargetType: 'channel' | 'dm' | null =
    bs.channelId && isValidDiscordSnowflake(bs.channelId)
      ? 'channel'
      : bs.userId && isValidDiscordSnowflake(bs.userId)
        ? 'dm'
        : null;
  const bootstrapTargetId =
    bootstrapTargetType === 'channel'
      ? bs.channelId!.trim()
      : bootstrapTargetType === 'dm'
        ? bs.userId!.trim()
        : null;
  const canBootstrapBot = Boolean(
    bs.botToken &&
      isValidDiscordBotToken(bs.botToken) &&
      bootstrapTargetType &&
      bootstrapTargetId &&
      config.encryptionKey,
  );

  if (!existingNotif) {
    let botTokenEnc: string | null = null;
    let enabled = 0;
    if (canBootstrapBot && bs.botToken && config.encryptionKey) {
      botTokenEnc = encryptSecret(bs.botToken, config.encryptionKey);
      enabled = 1;
    }
    db.prepare(
      `INSERT INTO notification_settings (
        id, discord_enabled, discord_bot_token_enc, discord_target_type, discord_target_id, notify_on_success, updated_at
      ) VALUES (1, ?, ?, ?, ?, 0, ?)`,
    ).run(enabled, botTokenEnc, bootstrapTargetType ?? 'channel', bootstrapTargetId, nowIso);
  } else if (
    !existingNotif.discord_bot_token_enc &&
    canBootstrapBot &&
    bs.botToken &&
    config.encryptionKey
  ) {
    const botTokenEnc = encryptSecret(bs.botToken, config.encryptionKey);
    db.prepare(
      `UPDATE notification_settings
       SET discord_bot_token_enc = ?, discord_target_type = ?, discord_target_id = ?, discord_enabled = 1, updated_at = ?
       WHERE id = 1`,
    ).run(botTokenEnc, bootstrapTargetType, bootstrapTargetId, nowIso);
  }

  // Seed default policy if none exist (starts paused so fresh installs never surprise users)
  const policyCount = db.prepare('SELECT COUNT(*) as count FROM backup_policies').get() as {
    count: number;
  };
  if (policyCount.count === 0) {
    const nextRun = computeInitialNextRun({
      intervalHours: 6,
      anchorTime: '02:00',
      timezone: config.defaultTimezone,
      now: new Date(),
    });
    db.prepare(
      `INSERT INTO backup_policies (
        name, enabled, paused, selection_mode, include_stopped, auto_include_new,
        container_names_json, targets_json, interval_hours, anchor_time, timezone,
        retention_hours, min_backups_to_keep, next_run_at, created_at, updated_at
      ) VALUES (?, 1, 1, 'all', 1, 1, '[]', '["google_drive","onedrive"]', 6, '02:00', ?, 168, 1, ?, ?, ?)`,
    ).run(
      'Default Host Backup',
      config.defaultTimezone,
      nextRun.toISOString(),
      nowIso,
      nowIso,
    );
  }
}
