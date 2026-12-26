import 'dotenv/config';
import path from 'node:path';

export interface AppConfig {
  port: number;
  host: string;
  appBaseUrl: string;
  appAccessToken: string | null;
  encryptionKey: Buffer | null;
  encryptionKeyConfigured: boolean;
  encryptionKeyError: string | null;
  dockerHost: string;
  dataDir: string;
  backupTempDir: string;
  defaultTimezone: string;
  google: {
    clientId: string;
    clientSecret: string;
    redirectUri: string;
    configured: boolean;
  };
  onedrive: {
    clientId: string;
    clientSecret: string;
    tenantId: string;
    redirectUri: string;
    configured: boolean;
  };
  discordBootstrap: {
    botToken: string | null;
    channelId: string | null;
    userId: string | null;
  };
}

export function parseEncryptionKey(raw?: string | null): {
  key: Buffer | null;
  error: string | null;
} {
  if (!raw || raw.trim() === '') {
    return { key: null, error: null };
  }
  const trimmed = raw.trim();

  // 64 hex chars => 32 bytes
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return { key: Buffer.from(trimmed, 'hex'), error: null };
  }

  // Base64 encoding of 32 bytes (typically 44 chars ending with =)
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) {
    const decoded = Buffer.from(trimmed, 'base64');
    if (decoded.length === 32) {
      return { key: decoded, error: null };
    }
  }

  return {
    key: null,
    error:
      'APP_ENCRYPTION_KEY must be a 32-byte key encoded as 64 hex characters or base64 (generate with: openssl rand -hex 32)',
  };
}

export function isValidTimezone(tz: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const portRaw = Number(env.PORT ?? '3080');
  const port = Number.isInteger(portRaw) && portRaw > 0 && portRaw <= 65535 ? portRaw : 3080;
  const host = (env.HOST ?? '127.0.0.1').trim() || '127.0.0.1';
  const appBaseUrl = (env.APP_BASE_URL ?? `http://localhost:${port}`).trim().replace(/\/+$/, '');
  const appAccessToken = env.APP_ACCESS_TOKEN?.trim() || null;

  const { key: encryptionKey, error: encryptionKeyError } = parseEncryptionKey(env.APP_ENCRYPTION_KEY);

  const dockerHost = (env.DOCKER_HOST ?? '/var/run/docker.sock').trim() || '/var/run/docker.sock';
  const dataDir = path.resolve(env.DATA_DIR?.trim() || './data');
  const backupTempDir = path.resolve(env.BACKUP_TEMP_DIR?.trim() || path.join(dataDir, 'tmp'));

  const requestedTz = env.DEFAULT_TIMEZONE?.trim() || 'UTC';
  const defaultTimezone = isValidTimezone(requestedTz) ? requestedTz : 'UTC';

  const googleClientId = env.GOOGLE_CLIENT_ID?.trim() || '';
  const googleClientSecret = env.GOOGLE_CLIENT_SECRET?.trim() || '';
  const googleRedirectUri =
    env.GOOGLE_REDIRECT_URI?.trim() || `${appBaseUrl}/api/auth/google/callback`;

  const onedriveClientId = env.ONEDRIVE_CLIENT_ID?.trim() || '';
  const onedriveClientSecret = env.ONEDRIVE_CLIENT_SECRET?.trim() || '';
  const onedriveTenantId = env.ONEDRIVE_TENANT_ID?.trim() || 'common';
  const onedriveRedirectUri =
    env.ONEDRIVE_REDIRECT_URI?.trim() || `${appBaseUrl}/api/auth/onedrive/callback`;

  return {
    port,
    host,
    appBaseUrl,
    appAccessToken,
    encryptionKey,
    encryptionKeyConfigured: encryptionKey !== null,
    encryptionKeyError,
    dockerHost,
    dataDir,
    backupTempDir,
    defaultTimezone,
    google: {
      clientId: googleClientId,
      clientSecret: googleClientSecret,
      redirectUri: googleRedirectUri,
      configured: Boolean(googleClientId && googleClientSecret),
    },
    onedrive: {
      clientId: onedriveClientId,
      clientSecret: onedriveClientSecret,
      tenantId: onedriveTenantId,
      redirectUri: onedriveRedirectUri,
      configured: Boolean(onedriveClientId && onedriveClientSecret),
    },
    discordBootstrap: {
      botToken: env.DISCORD_BOT_TOKEN?.trim() || null,
      channelId: env.DISCORD_CHANNEL_ID?.trim() || null,
      userId: env.DISCORD_USER_ID?.trim() || null,
    },
  };
}
