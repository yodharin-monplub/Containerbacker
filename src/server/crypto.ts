import crypto from 'node:crypto';

const CIPHER_PREFIX = 'v1';
const IV_BYTES = 12;
const KEY_BYTES = 32;
const DEFAULT_OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

function assertKey(key: Buffer | null): asserts key is Buffer {
  if (!key || key.length !== KEY_BYTES) {
    throw new Error(
      'APP_ENCRYPTION_KEY is not configured or invalid. Generate a 32-byte key with `openssl rand -hex 32` and add it to .env.',
    );
  }
}

export function encryptSecret(plaintext: string, key: Buffer | null): string {
  assertKey(key);
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${CIPHER_PREFIX}:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

export function decryptSecret(encoded: string, key: Buffer | null): string {
  assertKey(key);
  const parts = encoded.split(':');
  if (parts.length !== 4 || parts[0] !== CIPHER_PREFIX) {
    throw new Error('Invalid encrypted secret format.');
  }
  const iv = Buffer.from(parts[1], 'base64');
  const tag = Buffer.from(parts[2], 'base64');
  const ciphertext = Buffer.from(parts[3], 'base64');
  if (iv.length !== IV_BYTES || tag.length !== 16) {
    throw new Error('Invalid encrypted secret envelope.');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString('utf8');
}

export function generatePkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

export interface OAuthStatePayload {
  provider: 'google_drive' | 'onedrive';
  nonce: string;
  codeVerifier: string;
  issuedAt: number;
  returnTo?: string;
}

export function createSignedOAuthState(
  payload: Omit<OAuthStatePayload, 'nonce' | 'issuedAt'>,
  key: Buffer | null,
): string {
  assertKey(key);
  const fullPayload: OAuthStatePayload = {
    ...payload,
    nonce: crypto.randomBytes(16).toString('hex'),
    issuedAt: Date.now(),
  };
  const body = Buffer.from(JSON.stringify(fullPayload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', key).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function verifySignedOAuthState(
  token: string,
  expectedProvider: 'google_drive' | 'onedrive',
  key: Buffer | null,
  ttlMs = DEFAULT_OAUTH_STATE_TTL_MS,
): OAuthStatePayload {
  assertKey(key);
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0 || dotIdx === token.length - 1) {
    throw new Error('Invalid OAuth state parameter.');
  }
  const body = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  const expectedSig = crypto.createHmac('sha256', key).update(body).digest('base64url');

  const sigBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    throw new Error('OAuth state signature verification failed.');
  }

  let parsed: OAuthStatePayload;
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as OAuthStatePayload;
  } catch {
    throw new Error('OAuth state payload could not be parsed.');
  }

  if (parsed.provider !== expectedProvider) {
    throw new Error('OAuth state provider mismatch.');
  }
  if (typeof parsed.issuedAt !== 'number' || Date.now() - parsed.issuedAt > ttlMs || parsed.issuedAt > Date.now() + 60_000) {
    throw new Error('OAuth state has expired. Please try signing in again.');
  }
  if (!parsed.codeVerifier || typeof parsed.codeVerifier !== 'string') {
    throw new Error('OAuth state missing PKCE verifier.');
  }
  return parsed;
}

export function redactSecrets(input: string): string {
  if (!input) return '';
  return input
    // Discord webhook URLs
    .replace(
      /https?:\/\/(?:ptb\.|canary\.)?(?:discord|discordapp)\.com\/api\/(?:v\d+\/)?webhooks\/[^\s"'<>]+/gi,
      'https://discord.com/api/webhooks/[REDACTED]',
    )
    // Bearer / Bot Authorization headers
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
    .replace(/Bot\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bot [REDACTED]')
    // Raw Discord bot token pattern (base64.timestamp.hmac)
    .replace(/\b[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{25,}\b/g, '[REDACTED_BOT_TOKEN]')
    // Google OAuth access tokens
    .replace(/\bya29\.[A-Za-z0-9\-._]+/g, '[REDACTED_TOKEN]')
    // JSON secret/token fields
    .replace(
      /("(?:access_token|refresh_token|client_secret|id_token|password|api_key|webhook_url|bot_token|botToken|authorization)"\s*:\s*")([^"]+)(")/gi,
      '$1[REDACTED]$3',
    )
    // Query params carrying secrets
    .replace(
      /([?&](?:access_token|refresh_token|client_secret|code|sig|signature|key|token)=)([^&\s"']+)/gi,
      '$1[REDACTED]',
    );
}

export function maskWebhookUrl(url: string): string {
  const trimmed = url.trim();
  const match = trimmed.match(
    /^(https:\/\/(?:ptb\.|canary\.)?(?:discord|discordapp)\.com\/api\/(?:v\d+\/)?webhooks\/\d+\/)([^/?#]+)/i,
  );
  if (!match) {
    return '****';
  }
  const token = match[2];
  const tail = token.length > 4 ? token.slice(-4) : '';
  return `${match[1]}****${tail}`;
}

export function sanitizePathSegment(input: string, maxLength = 80): string {
  const cleaned = input
    .replace(/^\.+/, '')
    .replace(/\0/g, '')
    .replace(/\.{2,}/g, '_')
    .replace(/[/\\:*?"<>|@#!$&'`()[\]{};,=+~\s]+/g, '_')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '');

  const safe = cleaned || 'item';
  return safe.slice(0, maxLength).replace(/[._-]+$/g, '') || 'item';
}

export function isValidDiscordWebhookUrl(url: string): boolean {
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    const allowedHosts = new Set([
      'discord.com',
      'discordapp.com',
      'ptb.discord.com',
      'canary.discord.com',
    ]);
    if (!allowedHosts.has(host)) return false;
    return /^\/api\/(?:v\d+\/)?webhooks\/\d+\/[A-Za-z0-9._-]+$/.test(parsed.pathname);
  } catch {
    return false;
  }
}

export function isValidDiscordBotToken(token: string): boolean {
  const trimmed = token.trim();
  return trimmed.length >= 20 && !/\s/.test(trimmed);
}

export function isValidDiscordSnowflake(id: string): boolean {
  return /^\d{17,20}$/.test(id.trim());
}

export function maskDiscordBotToken(token: string): string {
  const trimmed = token.trim();
  if (trimmed.length <= 10) return '****';
  return `${trimmed.slice(0, 4)}…****${trimmed.slice(-4)}`;
}

export function isSensitiveEnvKey(envKey: string): boolean {
  return /(PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|PRIVATE_?KEY|WEBHOOK|CREDENTIAL|AUTH|DSN|CONNECTION_STRING|DATABASE_URL|REDIS_URL)/i.test(
    envKey,
  );
}
