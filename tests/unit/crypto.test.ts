import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { parseEncryptionKey } from '../../src/server/config.js';
import {
  createSignedOAuthState,
  decryptSecret,
  encryptSecret,
  generatePkcePair,
  isValidDiscordBotToken,
  isValidDiscordSnowflake,
  isValidDiscordWebhookUrl,
  maskDiscordBotToken,
  maskWebhookUrl,
  redactSecrets,
  sanitizePathSegment,
  verifySignedOAuthState,
} from '../../src/server/crypto.js';

describe('crypto & security helpers', () => {
  const key = crypto.randomBytes(32);

  it('encrypts and decrypts secrets using AES-256-GCM and detects tampering', () => {
    const secret = 'refresh-token-super-secret-value';
    const enc = encryptSecret(secret, key);
    expect(enc.startsWith('v1:')).toBe(true);
    expect(enc).not.toContain(secret);
    expect(decryptSecret(enc, key)).toBe(secret);

    const parts = enc.split(':');
    const tampered = `${parts[0]}:${parts[1]}:${parts[2]}:${Buffer.from('bad!').toString('base64')}`;
    expect(() => decryptSecret(tampered, key)).toThrow();
  });

  it('parses hex and base64 32-byte encryption keys and rejects invalid lengths', () => {
    const hex = key.toString('hex');
    const b64 = key.toString('base64');
    expect(parseEncryptionKey(hex).key?.equals(key)).toBe(true);
    expect(parseEncryptionKey(b64).key?.equals(key)).toBe(true);
    expect(parseEncryptionKey('too-short').error).toBeTruthy();
    expect(parseEncryptionKey('').key).toBeNull();
  });

  it('generates valid PKCE S256 pairs', () => {
    const { codeVerifier, codeChallenge } = generatePkcePair();
    expect(codeVerifier.length).toBeGreaterThanOrEqual(40);
    const expected = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
    expect(codeChallenge).toBe(expected);
  });

  it('signs and verifies OAuth state with provider check and expiry', () => {
    const state = createSignedOAuthState(
      { provider: 'google_drive', codeVerifier: 'verifier-123' },
      key,
    );
    const payload = verifySignedOAuthState(state, 'google_drive', key);
    expect(payload.codeVerifier).toBe('verifier-123');
    expect(payload.provider).toBe('google_drive');

    expect(() => verifySignedOAuthState(state, 'onedrive', key)).toThrow(/provider mismatch/i);
    expect(() => verifySignedOAuthState(`${state}x`, 'google_drive', key)).toThrow(/signature/i);
    expect(() => verifySignedOAuthState(state, 'google_drive', key, -1)).toThrow(/expired/i);
  });

  it('redacts tokens, Bearer/Bot headers, JSON secrets, and Discord webhooks', () => {
    const rawBotToken = ['MTAxMjM0NTY3ODkwMTIzNDU2Nzg', 'G1aBcD', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('.');
    const raw =
      `Failed Bearer ya29.abc123_XYZ Bot ${rawBotToken} raw=${rawBotToken} webhook https://discord.com/api/webhooks/123456789/secretTokenXYZ {"refresh_token":"r_secret","bot_token":"bt_secret"} ?access_token=tok123`;
    const safe = redactSecrets(raw);
    expect(safe).not.toContain('ya29.abc123_XYZ');
    expect(safe).not.toContain(rawBotToken);
    expect(safe).not.toContain('secretTokenXYZ');
    expect(safe).not.toContain('r_secret');
    expect(safe).not.toContain('bt_secret');
    expect(safe).not.toContain('tok123');
    expect(safe).toContain('Bot [REDACTED]');
    expect(safe).toContain('[REDACTED_BOT_TOKEN]');
  });

  it('validates and masks Discord bot tokens and snowflake IDs', () => {
    const token = ['MTAxMjM0NTY3ODkwMTIzNDU2Nzg', 'G1aBcD', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('.');
    expect(isValidDiscordBotToken(token)).toBe(true);
    expect(isValidDiscordBotToken('short')).toBe(false);
    expect(isValidDiscordBotToken('has space in token 123456789012345')).toBe(false);
    expect(maskDiscordBotToken(token)).toBe('MTAx…****6789');

    expect(isValidDiscordSnowflake('123456789012345678')).toBe(true);
    expect(isValidDiscordSnowflake('12345678901234567890')).toBe(true);
    expect(isValidDiscordSnowflake('12345')).toBe(false);
    expect(isValidDiscordSnowflake('12345678901234567a')).toBe(false);
  });

  it('validates and masks Discord webhook URLs', () => {
    const url = 'https://discord.com/api/webhooks/123456789012/abcdefghijklmnopqrstuvwxyz9876';
    expect(isValidDiscordWebhookUrl(url)).toBe(true);
    expect(isValidDiscordWebhookUrl('http://discord.com/api/webhooks/123/abc')).toBe(false);
    expect(isValidDiscordWebhookUrl('https://evil.example/api/webhooks/123/abc')).toBe(false);
    expect(maskWebhookUrl(url)).toBe('https://discord.com/api/webhooks/123456789012/****9876');
  });

  it('sanitizes path segments to prevent traversal', () => {
    expect(sanitizePathSegment('../../etc/passwd')).toBe('etc_passwd');
    expect(sanitizePathSegment('my app:latest/v1')).toBe('my_app_latest_v1');
    expect(sanitizePathSegment('...')).toBe('item');
    expect(sanitizePathSegment('a'.repeat(120), 40).length).toBeLessThanOrEqual(40);
  });
});
