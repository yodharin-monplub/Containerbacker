import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/server/app.js';
import { loadConfig } from '../../src/server/config.js';
import { initializeDatabase, openDatabase } from '../../src/server/db/index.js';
import { Repository } from '../../src/server/db/repositories.js';
import { DockerService } from '../../src/server/docker/service.js';
import { DiscordNotifier } from '../../src/server/notifications/discord.js';
import { BackupOrchestrator } from '../../src/server/scheduler/orchestrator.js';
import { computeNextRunAt } from '../../src/server/scheduler/schedule-math.js';
import { GoogleDriveProvider } from '../../src/server/storage/google-drive.js';
import { OneDriveProvider } from '../../src/server/storage/onedrive.js';
import { TokenManager } from '../../src/server/storage/token-manager.js';

describe('REST API integration (real HTTP listener)', () => {
  const key = crypto.randomBytes(32).toString('hex');
  const config = loadConfig({
    APP_ENCRYPTION_KEY: key,
    GOOGLE_CLIENT_ID: 'g-id',
    GOOGLE_CLIENT_SECRET: 'g-secret',
    ONEDRIVE_CLIENT_ID: 'o-id',
    ONEDRIVE_CLIENT_SECRET: 'o-secret',
    DATA_DIR: '/tmp/cb-api-test-unused',
    BACKUP_TEMP_DIR: '/tmp/cb-api-test-tmp',
    DOCKER_HOST: '/var/run/docker.sock',
  });

  const db = openDatabase(':memory:');
  initializeDatabase(db, config, computeNextRunAt);
  const repo = new Repository(db);
  const docker = new DockerService(config.dockerHost);
  const providers = {
    google_drive: new GoogleDriveProvider(config.google),
    onedrive: new OneDriveProvider(config.onedrive),
  };
  const tokens = new TokenManager(repo, config, providers);
  const notifier = new DiscordNotifier(repo, config);
  const orchestrator = new BackupOrchestrator(repo, config, docker, tokens, notifier);

  let app: Awaited<ReturnType<typeof createApp>>;
  let baseUrl = '';

  beforeAll(async () => {
    app = await createApp({
      config,
      repo,
      docker,
      tokens,
      orchestrator,
      notifier,
      webDistDir: '/nonexistent-dir-for-api-test',
    });
    baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
  });

  afterAll(async () => {
    await app?.close();
    db.close();
  });

  it('serves /api/health with Docker reachability and config flags', async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: string;
      config: { encryptionKeyConfigured: boolean };
      docker: { reachable: boolean };
    };
    expect(body.status).toBe('ok');
    expect(body.config.encryptionKeyConfigured).toBe(true);
    expect(body.docker.reachable).toBe(true);
  });

  it('manages policy updates, pause/resume, and schedule previews', async () => {
    const listRes = await fetch(`${baseUrl}/api/policies`);
    const listBody = (await listRes.json()) as { policies: Array<{ id: number }> };
    const policyId = listBody.policies[0].id;

    const updateRes = await fetch(`${baseUrl}/api/policies/${policyId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        intervalHours: 4,
        anchorTime: '01:00',
        retentionHours: 72,
        minBackupsToKeep: 2,
      }),
    });
    expect(updateRes.status).toBe(200);
    const updated = (await updateRes.json()) as {
      policy: { intervalHours: number; retentionHours: number };
    };
    expect(updated.policy.intervalHours).toBe(4);
    expect(updated.policy.retentionHours).toBe(72);

    const resumeRes = await fetch(`${baseUrl}/api/policies/${policyId}/resume`, {
      method: 'POST',
    });
    expect(resumeRes.status).toBe(200);
    expect(((await resumeRes.json()) as { policy: { paused: boolean } }).policy.paused).toBe(false);

    const pauseRes = await fetch(`${baseUrl}/api/policies/${policyId}/pause`, {
      method: 'POST',
    });
    expect(pauseRes.status).toBe(200);
    expect(((await pauseRes.json()) as { policy: { paused: boolean } }).policy.paused).toBe(true);

    const previewRes = await fetch(`${baseUrl}/api/policies/preview-schedule`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        intervalHours: 6,
        anchorTime: '02:00',
        timezone: 'UTC',
        count: 3,
      }),
    });
    expect(previewRes.status).toBe(200);
    expect(((await previewRes.json()) as { upcomingRuns: string[] }).upcomingRuns).toHaveLength(3);
  });

  it('masks Discord bot token and never returns raw secret', async () => {
    const rawToken = ['MTAxMjM0NTY3ODkwMTIzNDU2Nzg', 'G1aBcD', 'SuperSecretBotTokenValue9999'].join('.');
    const channelId = '123456789012345678';
    const putRes = await fetch(`${baseUrl}/api/notifications/discord`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        botToken: rawToken,
        targetType: 'channel',
        targetId: channelId,
        enabled: true,
      }),
    });
    expect(putRes.status).toBe(200);
    const putText = await putRes.text();
    expect(putText).not.toContain('SuperSecretBotTokenValue9999');
    const putBody = JSON.parse(putText) as {
      isConfigured: boolean;
      hasBotToken: boolean;
      maskedBotToken: string;
      targetType: string;
      targetId: string;
    };
    expect(putBody.isConfigured).toBe(true);
    expect(putBody.hasBotToken).toBe(true);
    expect(putBody.maskedBotToken).toContain('****9999');
    expect(putBody.targetType).toBe('channel');
    expect(putBody.targetId).toBe(channelId);

    const getRes = await fetch(`${baseUrl}/api/notifications/discord`);
    expect(getRes.status).toBe(200);
    const getText = await getRes.text();
    expect(getText).not.toContain('SuperSecretBotTokenValue9999');
    const getBody = JSON.parse(getText) as {
      isConfigured: boolean;
      hasBotToken: boolean;
      enabled: boolean;
    };
    expect(getBody.isConfigured).toBe(true);
    expect(getBody.hasBotToken).toBe(true);
    expect(getBody.enabled).toBe(true);
  });

  it('rejects tampered OAuth callback state (CSRF protection)', async () => {
    const res = await fetch(
      `${baseUrl}/api/auth/google/callback?code=fake&state=tampered.state`,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/signature|invalid/i);
  });

  it('requires APP_ACCESS_TOKEN for OAuth start and returns authUrl + CSRF cookie via POST', async () => {
    const protectedConfig = loadConfig({
      APP_ENCRYPTION_KEY: key,
      APP_ACCESS_TOKEN: 'test-access-token-123456',
      GOOGLE_CLIENT_ID: 'g-id',
      GOOGLE_CLIENT_SECRET: 'g-secret',
      DATA_DIR: '/tmp/cb-api-test-unused',
      BACKUP_TEMP_DIR: '/tmp/cb-api-test-tmp',
      DOCKER_HOST: '/var/run/docker.sock',
    });
    const protectedApp = await createApp({
      config: protectedConfig,
      repo,
      docker,
      tokens,
      orchestrator,
      notifier,
      webDistDir: '/nonexistent-dir-for-api-test',
    });
    const protectedUrl = await protectedApp.listen({ port: 0, host: '127.0.0.1' });
    try {
      const unauthRes = await fetch(`${protectedUrl}/api/auth/google/start`, {
        redirect: 'manual',
      });
      expect(unauthRes.status).toBe(401);

      const authRes = await fetch(`${protectedUrl}/api/auth/google/start`, {
        method: 'POST',
        headers: { 'X-Access-Token': 'test-access-token-123456' },
      });
      expect(authRes.status).toBe(200);
      const body = (await authRes.json()) as { authUrl: string };
      expect(body.authUrl).toContain('accounts.google.com');
      expect(authRes.headers.get('set-cookie')).toContain('cb_oauth_google=');
    } finally {
      await protectedApp.close();
    }
  });
});
