import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import { isValidTimezone, type AppConfig } from './config.js';
import {
  createSignedOAuthState,
  decryptSecret,
  encryptSecret,
  generatePkcePair,
  isSensitiveEnvKey,
  isValidDiscordBotToken,
  isValidDiscordSnowflake,
  maskDiscordBotToken,
  redactSecrets,
  sanitizePathSegment,
  verifySignedOAuthState,
} from './crypto.js';
import type { CloudProviderId, Repository } from './db/repositories.js';
import {
  ChecksumMismatchError,
  MANIFEST_FILENAME,
  validateManifest,
} from './docker/manifest.js';
import type { DockerService } from './docker/service.js';
import type { DiscordNotifier } from './notifications/discord.js';
import {
  RunConflictError,
  type BackupOrchestrator,
} from './scheduler/orchestrator.js';
import {
  computeNextRunAt,
  previewUpcomingRuns,
} from './scheduler/schedule-math.js';
import type { TokenManager } from './storage/token-manager.js';

export interface AppDeps {
  config: AppConfig;
  repo: Repository;
  docker: DockerService;
  tokens: TokenManager;
  orchestrator: BackupOrchestrator;
  notifier: DiscordNotifier;
  webDistDir?: string;
}

const providerParamSchema = z.enum(['google_drive', 'onedrive']);

const policyInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  enabled: z.boolean().default(true),
  paused: z.boolean().default(false),
  selectionMode: z.enum(['all', 'selected']).default('all'),
  includeStopped: z.boolean().default(true),
  autoIncludeNew: z.boolean().default(true),
  containerNames: z.array(z.string().trim().min(1)).default([]),
  targets: z.array(z.enum(['google_drive', 'onedrive'])).min(1).default(['google_drive', 'onedrive']),
  intervalHours: z.number().int().min(1).max(720),
  anchorTime: z.string().regex(/^([01]?\d|2[0-3]):[0-5]\d$/, 'anchorTime must be HH:MM'),
  timezone: z.string().refine(isValidTimezone, 'Invalid IANA timezone'),
  retentionHours: z.number().int().min(1).max(24 * 365 * 5),
  minBackupsToKeep: z.number().int().min(0).max(100),
});

const policyUpdateSchema = policyInputSchema.partial();

const schedulePreviewSchema = z.object({
  intervalHours: z.number().int().min(1).max(720),
  anchorTime: z.string().regex(/^([01]?\d|2[0-3]):[0-5]\d$/),
  timezone: z.string().refine(isValidTimezone, 'Invalid IANA timezone'),
  count: z.number().int().min(1).max(12).optional(),
});

const restoreSourceSchema = z.object({
  source: z.enum(['local', 'google_drive', 'onedrive']),
  snapshotId: z.number().int().positive().optional(),
  snapshotName: z.string().min(1).optional(),
  remoteFolderId: z.string().min(1).optional(),
});

const restoreExecuteSchema = restoreSourceSchema.extend({
  conflictStrategy: z.enum(['abort', 'replace', 'copy']).default('abort'),
  containerNameOverride: z.string().trim().max(120).optional(),
  portOverrides: z
    .record(
      z.string(),
      z.array(
        z.object({
          hostIp: z.string().default(''),
          hostPort: z.string(),
        }),
      ),
    )
    .optional(),
  startAfterCreate: z.boolean().default(true),
});

function parseProviderFromRoute(raw: string): CloudProviderId {
  if (raw === 'google') return 'google_drive';
  return providerParamSchema.parse(raw);
}

export async function createApp(deps: AppDeps): Promise<FastifyInstance> {
  const { config, repo, docker, tokens, orchestrator, notifier } = deps;
  const app = Fastify({ logger: false, trustProxy: true });

  await app.register(cookie);

  // Optional API access token middleware when exposed beyond localhost
  app.addHook('onRequest', async (request, reply) => {
    if (!config.appAccessToken) return;
    const urlPath = request.url.split('?')[0];
    if (!urlPath.startsWith('/api/')) return;
    if (urlPath === '/api/health') return;
    if (urlPath === '/api/auth/google/callback' || urlPath === '/api/auth/onedrive/callback') return;

    const authHeader = request.headers.authorization;
    const bearer = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const xToken = typeof request.headers['x-access-token'] === 'string' ? request.headers['x-access-token'].trim() : '';
    const candidate = bearer || xToken;

    const expectedBuf = Buffer.from(config.appAccessToken, 'utf8');
    const actualBuf = Buffer.from(candidate, 'utf8');
    if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
      return reply.code(401).send({ error: 'Unauthorized. Valid APP_ACCESS_TOKEN required.' });
    }
  });

  // ---- Health ----
  app.get('/api/health', async () => {
    const engine = await docker.getEngineInfo();
    const connections = repo.listCloudConnections();
    const notif = repo.getNotificationSettings();
    return {
      status: 'ok',
      time: new Date().toISOString(),
      docker: engine,
      authRequired: Boolean(config.appAccessToken),
      config: {
        encryptionKeyConfigured: config.encryptionKeyConfigured,
        encryptionKeyError: config.encryptionKeyError,
        googleConfigured: config.google.configured,
        onedriveConfigured: config.onedrive.configured,
        googleRedirectUri: config.google.redirectUri,
        onedriveRedirectUri: config.onedrive.redirectUri,
        defaultTimezone: config.defaultTimezone,
        backupTempDir: config.backupTempDir,
        dockerHost: config.dockerHost,
      },
      connections: {
        google_drive: connections.some((c) => c.provider === 'google_drive'),
        onedrive: connections.some((c) => c.provider === 'onedrive'),
      },
      discord: {
        configured: Boolean(notif.discord_bot_token_enc && notif.discord_target_id),
        enabled: Boolean(notif.discord_enabled),
      },
      activePolicyIds: orchestrator.getActivePolicyIds(),
    };
  });

  // ---- Containers ----
  app.get('/api/containers', async (_request, reply) => {
    try {
      const containers = await docker.listContainers();
      return { containers };
    } catch (err) {
      return reply.code(503).send({
        error: `Could not connect to Docker daemon (${config.dockerHost}): ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  });

  app.get<{ Params: { id: string } }>('/api/containers/:id/manifest', async (request, reply) => {
    try {
      const manifest = await docker.captureManifest(request.params.id);
      const envPreview = manifest.env.map((entry) => {
        const idx = entry.indexOf('=');
        if (idx === -1) return { key: entry, value: '', sensitive: false };
        const key = entry.slice(0, idx);
        return { key, value: entry.slice(idx + 1), sensitive: isSensitiveEnvKey(key) };
      });
      return { manifest, envPreview };
    } catch (err) {
      return reply.code(404).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // ---- Cloud OAuth & Folders ----
  app.get('/api/auth/providers', async () => {
    const providerIds: CloudProviderId[] = ['google_drive', 'onedrive'];
    const result = providerIds.map((id) => {
      const provider = tokens.getProvider(id);
      const conn = repo.getCloudConnection(id);
      return {
        id,
        displayName: provider.displayName,
        envConfigured: provider.isConfigured(),
        connected: Boolean(conn),
        accountEmail: conn?.account_email ?? null,
        accountName: conn?.account_name ?? null,
        folderId: conn?.folder_id ?? null,
        folderName: conn?.folder_name ?? null,
        folderPath: conn?.folder_path ?? null,
        connectedAt: conn?.connected_at ?? null,
        tokenExpiresAt: conn?.token_expires_at ?? null,
        lastError: conn?.last_error ?? null,
        redirectUri: id === 'google_drive' ? config.google.redirectUri : config.onedrive.redirectUri,
      };
    });
    return { providers: result };
  });

  function registerOAuthRoutes(routeSlug: 'google' | 'onedrive', providerId: CloudProviderId) {
    const cookieName = `cb_oauth_${routeSlug}`;

    const prepareOAuthStart = (reply: import('fastify').FastifyReply): { authUrl: string } | null => {
      const provider = tokens.getProvider(providerId);
      if (!config.encryptionKey) {
        void reply.code(400).send({
          error:
            config.encryptionKeyError ||
            'APP_ENCRYPTION_KEY is required before connecting cloud accounts. Generate one with `openssl rand -hex 32` and add it to .env.',
        });
        return null;
      }
      if (!provider.isConfigured()) {
        const prefix = providerId === 'google_drive' ? 'GOOGLE' : 'ONEDRIVE';
        void reply.code(400).send({
          error: `${provider.displayName} OAuth is not configured. Set ${prefix}_CLIENT_ID and ${prefix}_CLIENT_SECRET in .env.`,
        });
        return null;
      }

      const { codeVerifier, codeChallenge } = generatePkcePair();
      const state = createSignedOAuthState({ provider: providerId, codeVerifier }, config.encryptionKey);

      reply.setCookie(cookieName, crypto.createHash('sha256').update(state).digest('hex'), {
        httpOnly: true,
        sameSite: 'lax',
        secure: config.appBaseUrl.startsWith('https://'),
        path: '/',
        maxAge: 600,
      });

      return { authUrl: provider.getAuthUrl(state, codeChallenge) };
    };

    app.get(`/api/auth/${routeSlug}/start`, async (_request, reply) => {
      const started = prepareOAuthStart(reply);
      if (!started) return;
      return reply.redirect(started.authUrl);
    });

    app.post(`/api/auth/${routeSlug}/start`, async (_request, reply) => {
      const started = prepareOAuthStart(reply);
      if (!started) return;
      return { authUrl: started.authUrl };
    });

    app.get<{
      Querystring: { code?: string; state?: string; error?: string; error_description?: string };
    }>(`/api/auth/${routeSlug}/callback`, async (request, reply) => {
      const redirectBase = `${config.appBaseUrl}/?tab=cloud`;
      if (request.query.error) {
        const desc = redactSecrets(request.query.error_description || request.query.error);
        repo.log('warn', 'auth', `${routeSlug} OAuth cancelled/failed: ${desc}`);
        return reply.redirect(`${redirectBase}&oauth_error=${encodeURIComponent(desc)}`);
      }

      const { code, state } = request.query;
      if (!code || !state) {
        return reply.code(400).send({ error: 'Missing OAuth code or state parameter.' });
      }
      if (!config.encryptionKey) {
        return reply.code(400).send({ error: 'APP_ENCRYPTION_KEY is not configured.' });
      }

      try {
        const payload = verifySignedOAuthState(state, providerId, config.encryptionKey);
        const expectedCookie = request.cookies[cookieName];
        if (expectedCookie) {
          const actualHash = crypto.createHash('sha256').update(state).digest('hex');
          if (expectedCookie !== actualHash) {
            throw new Error('OAuth CSRF cookie mismatch.');
          }
        }

        const provider = tokens.getProvider(providerId);
        const exchanged = await provider.exchangeCodeForTokens(code, payload.codeVerifier);
        const account = await provider.getAccountInfo(exchanged.accessToken).catch(() => ({
          email: null,
          name: null,
        }));

        const accessEnc = encryptSecret(exchanged.accessToken, config.encryptionKey);
        const refreshEnc = exchanged.refreshToken
          ? encryptSecret(exchanged.refreshToken, config.encryptionKey)
          : null;

        repo.upsertCloudConnection({
          provider: providerId,
          accountEmail: account.email,
          accountName: account.name,
          accessTokenEnc: accessEnc,
          refreshTokenEnc: refreshEnc,
          tokenExpiresAt: exchanged.expiresAt ? exchanged.expiresAt.toISOString() : null,
        });

        // Ensure default backup folder exists right away
        await tokens.ensureTargetFolder(providerId, exchanged.accessToken).catch(() => undefined);

        repo.log(
          'info',
          'auth',
          `Connected ${provider.displayName} account (${account.email || account.name || 'authenticated'}).`,
        );

        reply.clearCookie(cookieName, { path: '/' });
        return reply.redirect(`${redirectBase}&oauth_connected=${providerId}`);
      } catch (err) {
        const msg = redactSecrets(err instanceof Error ? err.message : String(err));
        repo.log('error', 'auth', `${providerId} OAuth callback failed: ${msg}`);
        return reply.code(400).send({ error: msg });
      }
    });
  }

  registerOAuthRoutes('google', 'google_drive');
  registerOAuthRoutes('onedrive', 'onedrive');

  app.post<{ Params: { provider: string } }>('/api/auth/:provider/disconnect', async (request, reply) => {
    let providerId: CloudProviderId;
    try {
      providerId = parseProviderFromRoute(request.params.provider);
    } catch {
      return reply.code(400).send({ error: 'Invalid cloud provider.' });
    }
    repo.deleteCloudConnection(providerId);
    repo.log('info', 'auth', `Disconnected ${tokens.getProvider(providerId).displayName}.`);
    return { ok: true };
  });

  app.get<{
    Params: { provider: string };
    Querystring: { parentId?: string };
  }>('/api/auth/:provider/folders', async (request, reply) => {
    let providerId: CloudProviderId;
    try {
      providerId = parseProviderFromRoute(request.params.provider);
    } catch {
      return reply.code(400).send({ error: 'Invalid cloud provider.' });
    }
    try {
      const accessToken = await tokens.getValidAccessToken(providerId);
      const folders = await tokens.getProvider(providerId).listFolders(accessToken, request.query.parentId || 'root');
      return { folders };
    } catch (err) {
      return reply.code(400).send({ error: redactSecrets(err instanceof Error ? err.message : String(err)) });
    }
  });

  app.post<{
    Params: { provider: string };
    Body: { name?: string; parentId?: string };
  }>('/api/auth/:provider/folders', async (request, reply) => {
    let providerId: CloudProviderId;
    try {
      providerId = parseProviderFromRoute(request.params.provider);
    } catch {
      return reply.code(400).send({ error: 'Invalid cloud provider.' });
    }
    const name = request.body?.name?.trim();
    if (!name) return reply.code(400).send({ error: 'Folder name is required.' });
    try {
      const accessToken = await tokens.getValidAccessToken(providerId);
      const folder = await tokens
        .getProvider(providerId)
        .ensureFolder(accessToken, name, request.body?.parentId || 'root');
      return { folder };
    } catch (err) {
      return reply.code(400).send({ error: redactSecrets(err instanceof Error ? err.message : String(err)) });
    }
  });

  app.put<{
    Params: { provider: string };
    Body: { id?: string; name?: string; path?: string };
  }>('/api/auth/:provider/folder', async (request, reply) => {
    let providerId: CloudProviderId;
    try {
      providerId = parseProviderFromRoute(request.params.provider);
    } catch {
      return reply.code(400).send({ error: 'Invalid cloud provider.' });
    }
    if (!request.body?.id || !request.body?.name) {
      return reply.code(400).send({ error: 'Folder id and name are required.' });
    }
    const conn = repo.getCloudConnection(providerId);
    if (!conn) return reply.code(404).send({ error: 'Provider is not connected.' });
    repo.setCloudFolder(providerId, {
      id: request.body.id,
      name: request.body.name,
      path: request.body.path || `/${request.body.name}`,
    });
    repo.log('info', 'auth', `Set ${tokens.getProvider(providerId).displayName} backup folder to "${request.body.name}".`);
    return { ok: true };
  });

  // ---- Policies & Scheduling ----
  app.post('/api/policies/preview-schedule', async (request, reply) => {
    const parsed = schedulePreviewSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message || 'Invalid schedule input.' });
    }
    const upcoming = previewUpcomingRuns(
      {
        intervalHours: parsed.data.intervalHours,
        anchorTime: parsed.data.anchorTime,
        timezone: parsed.data.timezone,
      },
      parsed.data.count ?? 4,
    );
    return { upcomingRuns: upcoming.map((d) => d.toISOString()) };
  });

  app.get('/api/policies', async () => {
    const policies = repo.listPolicies().map((p) => ({
      ...p,
      isRunning: orchestrator.isPolicyRunning(p.id),
    }));
    return { policies };
  });

  app.post('/api/policies', async (request, reply) => {
    const parsed = policyInputSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message || 'Invalid policy.' });
    }
    const d = parsed.data;
    const nextRunAt = computeNextRunAt({
      intervalHours: d.intervalHours,
      anchorTime: d.anchorTime,
      timezone: d.timezone,
    }).toISOString();
    const policy = repo.createPolicy({ ...d, nextRunAt });
    repo.log('info', 'policy', `Created backup policy "${policy.name}".`);
    return reply.code(201).send({ policy });
  });

  app.put<{ Params: { id: string } }>('/api/policies/:id', async (request, reply) => {
    const id = Number(request.params.id);
    const existing = repo.getPolicy(id);
    if (!existing) return reply.code(404).send({ error: 'Policy not found.' });

    const parsed = policyUpdateSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message || 'Invalid policy update.' });
    }
    const patch = parsed.data;
    const nextInterval = patch.intervalHours ?? existing.intervalHours;
    const nextAnchor = patch.anchorTime ?? existing.anchorTime;
    const nextTz = patch.timezone ?? existing.timezone;
    const nextRunAt = computeNextRunAt({
      intervalHours: nextInterval,
      anchorTime: nextAnchor,
      timezone: nextTz,
    }).toISOString();

    const updated = repo.updatePolicy(id, { ...patch, nextRunAt });
    repo.log('info', 'policy', `Updated backup policy "${existing.name}" (every ${nextInterval}h @ ${nextAnchor} ${nextTz}).`);
    return { policy: updated };
  });

  app.delete<{ Params: { id: string } }>('/api/policies/:id', async (request, reply) => {
    const id = Number(request.params.id);
    const deleted = repo.deletePolicy(id);
    if (!deleted) return reply.code(404).send({ error: 'Policy not found.' });
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/policies/:id/pause', async (request, reply) => {
    const id = Number(request.params.id);
    const updated = repo.updatePolicy(id, { paused: true });
    if (!updated) return reply.code(404).send({ error: 'Policy not found.' });
    repo.log('info', 'policy', `Paused policy "${updated.name}".`);
    return { policy: updated };
  });

  app.post<{ Params: { id: string } }>('/api/policies/:id/resume', async (request, reply) => {
    const id = Number(request.params.id);
    const existing = repo.getPolicy(id);
    if (!existing) return reply.code(404).send({ error: 'Policy not found.' });
    const nextRunAt = computeNextRunAt({
      intervalHours: existing.intervalHours,
      anchorTime: existing.anchorTime,
      timezone: existing.timezone,
    }).toISOString();
    const updated = repo.updatePolicy(id, { paused: false, enabled: true, nextRunAt });
    repo.log('info', 'policy', `Resumed policy "${existing.name}". Next run at ${nextRunAt}.`);
    return { policy: updated };
  });

  app.post<{
    Params: { id: string };
    Body: { containerIds?: string[]; wait?: boolean };
  }>('/api/policies/:id/run', async (request, reply) => {
    const id = Number(request.params.id);
    const policy = repo.getPolicy(id);
    if (!policy) return reply.code(404).send({ error: 'Policy not found.' });
    if (orchestrator.isPolicyRunning(id)) {
      return reply.code(409).send({ error: `Backup policy "${policy.name}" is already running.` });
    }

    const containerIds = Array.isArray(request.body?.containerIds)
      ? request.body.containerIds.filter((s) => typeof s === 'string' && s.trim().length > 0)
      : undefined;
    const trigger = containerIds && containerIds.length > 0 ? 'single_container' : 'manual';

    if (request.body?.wait) {
      try {
        const result = await orchestrator.runBackupForPolicy(id, trigger, containerIds);
        return { result };
      } catch (err) {
        if (err instanceof RunConflictError) {
          return reply.code(409).send({ error: err.message });
        }
        return reply.code(500).send({ error: redactSecrets(err instanceof Error ? err.message : String(err)) });
      }
    }

    // Launch asynchronously so large multi-GB image exports never hit HTTP timeouts
    void orchestrator.runBackupForPolicy(id, trigger, containerIds).catch((err) => {
      repo.log('error', 'backup', `Manual backup run failed: ${redactSecrets(err instanceof Error ? err.message : String(err))}`);
    });
    return reply.code(202).send({
      accepted: true,
      policyId: id,
      message: 'Backup started. Check Activity Logs and Backup Runs for live status.',
    });
  });

  // ---- Runs & Backups / Restore ----
  app.get<{ Querystring: { limit?: string } }>('/api/runs', async (request) => {
    const limit = request.query.limit ? Number(request.query.limit) : 50;
    return { runs: repo.listRuns(Number.isFinite(limit) ? limit : 50) };
  });

  app.get<{ Querystring: { source?: string; limit?: string } }>('/api/backups', async (request, reply) => {
    const source = request.query.source || 'local';
    if (source === 'local') {
      const limit = request.query.limit ? Number(request.query.limit) : 100;
      const snapshots = repo.listSnapshots({ limit: Number.isFinite(limit) ? limit : 100 });
      return {
        source: 'local',
        backups: snapshots.map((s) => ({
          id: s.id,
          snapshotName: s.snapshotName,
          containerId: s.containerId,
          containerName: s.containerName,
          imageRef: s.imageRef,
          imageId: s.imageId,
          archiveSizeBytes: s.archiveSizeBytes,
          sha256Archive: s.sha256Archive,
          sha256Manifest: s.sha256Manifest,
          status: s.status,
          errorMessage: s.errorMessage,
          createdAt: s.createdAt,
          expiresAt: s.expiresAt,
          uploads: s.uploads.map((u) => ({
            provider: u.provider,
            status: u.status,
            remoteFolderId: u.remoteFolderId,
            remoteFolderPath: u.remoteFolderPath,
            bytesUploaded: u.bytesUploaded,
            errorStage: u.errorStage,
            errorMessage: u.errorMessage,
          })),
        })),
      };
    }

    if (source === 'google_drive' || source === 'onedrive') {
      try {
        const accessToken = await tokens.getValidAccessToken(source);
        const folder = await tokens.ensureTargetFolder(source, accessToken);
        const remote = await tokens
          .getProvider(source)
          .listRemoteSnapshots(accessToken, folder.id, folder.path);
        return { source, folder, backups: remote };
      } catch (err) {
        return reply.code(400).send({ error: redactSecrets(err instanceof Error ? err.message : String(err)) });
      }
    }

    return reply.code(400).send({ error: 'Invalid source. Use local, google_drive, or onedrive.' });
  });

  async function resolveRemoteTarget(input: z.infer<typeof restoreSourceSchema>): Promise<{
    providerId: CloudProviderId;
    remoteFolderId: string;
    snapshotName: string;
    cachedManifestJson?: string | null;
  }> {
    if (input.source === 'local') {
      const snap = input.snapshotId
        ? repo.getSnapshotById(input.snapshotId)
        : input.snapshotName
          ? repo.getSnapshotByName(input.snapshotName)
          : null;
      if (!snap) throw new Error('Backup snapshot not found.');
      const validUpload = snap.uploads.find((u) => u.status === 'success' && u.remoteFolderId);
      if (!validUpload || !validUpload.remoteFolderId) {
        throw new Error('This snapshot has no completed cloud upload to restore from.');
      }
      return {
        providerId: validUpload.provider,
        remoteFolderId: validUpload.remoteFolderId,
        snapshotName: snap.snapshotName,
        cachedManifestJson: snap.manifestJson,
      };
    }
    if (!input.remoteFolderId) {
      throw new Error('remoteFolderId is required when restoring from a cloud provider.');
    }
    return {
      providerId: input.source,
      remoteFolderId: input.remoteFolderId,
      snapshotName: input.snapshotName || input.remoteFolderId,
    };
  }

  app.post('/api/backups/preview-restore', async (request, reply) => {
    const parsed = restoreSourceSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message || 'Invalid restore preview request.' });
    }

    let tmpDir: string | null = null;
    try {
      const target = await resolveRemoteTarget(parsed.data);
      let manifestObj: unknown;
      if (target.cachedManifestJson) {
        manifestObj = JSON.parse(target.cachedManifestJson);
      } else {
        const accessToken = await tokens.getValidAccessToken(target.providerId);
        tmpDir = path.join(
          config.backupTempDir,
          `preview_${sanitizePathSegment(target.snapshotName, 40)}_${Date.now()}`,
        );
        const files = await tokens
          .getProvider(target.providerId)
          .downloadSnapshot(accessToken, target.remoteFolderId, tmpDir, [MANIFEST_FILENAME]);
        if (!files[MANIFEST_FILENAME]) {
          throw new Error(`Snapshot is missing ${MANIFEST_FILENAME}.`);
        }
        manifestObj = JSON.parse(await fs.promises.readFile(files[MANIFEST_FILENAME], 'utf8'));
      }

      const manifest = validateManifest(manifestObj);
      const preview = await docker.previewRestore(manifest);
      return { preview, provider: target.providerId, remoteFolderId: target.remoteFolderId };
    } catch (err) {
      return reply.code(400).send({ error: redactSecrets(err instanceof Error ? err.message : String(err)) });
    } finally {
      if (tmpDir) {
        await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  });

  app.post('/api/backups/restore', async (request, reply) => {
    const parsed = restoreExecuteSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message || 'Invalid restore request.' });
    }

    let tmpDir: string | null = null;
    try {
      const target = await resolveRemoteTarget(parsed.data);
      const accessToken = await tokens.getValidAccessToken(target.providerId);
      tmpDir = path.join(
        config.backupTempDir,
        `restore_${sanitizePathSegment(target.snapshotName, 40)}_${Date.now()}`,
      );

      repo.log(
        'info',
        'restore',
        `Downloading snapshot "${target.snapshotName}" from ${target.providerId} for verified restore.`,
      );
      await tokens
        .getProvider(target.providerId)
        .downloadSnapshot(accessToken, target.remoteFolderId, tmpDir);

      const result = await docker.redeployFromBundle(tmpDir, {
        conflictStrategy: parsed.data.conflictStrategy,
        containerNameOverride: parsed.data.containerNameOverride,
        portOverrides: parsed.data.portOverrides,
        startAfterCreate: parsed.data.startAfterCreate,
      });

      repo.log(
        'info',
        'restore',
        `Redeployed "${result.containerName}" (${result.imageRef}) from ${target.providerId} backup. Started=${result.started}.`,
      );
      return { result };
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      repo.log('error', 'restore', `Restore failed: ${msg}`);
      const status = err instanceof ChecksumMismatchError ? 422 : 400;
      return reply.code(status).send({ error: msg });
    } finally {
      if (tmpDir) {
        await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  });

  app.post<{ Body: { policyId?: number } }>('/api/retention/prune', async (request, reply) => {
    try {
      const result = await orchestrator.runRetentionPrune(request.body?.policyId);
      return { result };
    } catch (err) {
      return reply.code(500).send({ error: redactSecrets(err instanceof Error ? err.message : String(err)) });
    }
  });

  // ---- Discord Bot Notifications ----
  app.get('/api/notifications/discord', async () => {
    const s = repo.getNotificationSettings();
    let maskedBotToken: string | null = null;
    if (s.discord_bot_token_enc && config.encryptionKey) {
      try {
        const plain = decryptSecret(s.discord_bot_token_enc, config.encryptionKey);
        maskedBotToken = maskDiscordBotToken(plain);
      } catch {
        maskedBotToken = '**** (decryption error — verify APP_ENCRYPTION_KEY)';
      }
    } else if (s.discord_bot_token_enc) {
      maskedBotToken = '**** (APP_ENCRYPTION_KEY missing)';
    }
    return {
      isConfigured: Boolean(s.discord_bot_token_enc && s.discord_target_id),
      hasBotToken: Boolean(s.discord_bot_token_enc),
      maskedBotToken,
      targetType: s.discord_target_type === 'dm' ? 'dm' : 'channel',
      targetId: s.discord_target_id,
      enabled: Boolean(s.discord_enabled),
      notifyOnSuccess: Boolean(s.notify_on_success),
      updatedAt: s.updated_at,
    };
  });

  app.put<{
    Body: {
      botToken?: string | null;
      targetType?: 'channel' | 'dm';
      targetId?: string | null;
      enabled?: boolean;
      notifyOnSuccess?: boolean;
    };
  }>('/api/notifications/discord', async (request, reply) => {
    const body = request.body ?? {};
    let discordBotTokenEnc: string | null | undefined;
    let discordTargetType: 'channel' | 'dm' | undefined;
    let discordTargetId: string | null | undefined;

    if (body.botToken === null || body.botToken === '') {
      discordBotTokenEnc = null;
    } else if (typeof body.botToken === 'string') {
      if (!config.encryptionKey) {
        return reply.code(400).send({
          error:
            config.encryptionKeyError ||
            'APP_ENCRYPTION_KEY must be configured in .env before saving secrets.',
        });
      }
      if (!isValidDiscordBotToken(body.botToken)) {
        return reply.code(400).send({
          error: 'Invalid Discord bot token format.',
        });
      }
      discordBotTokenEnc = encryptSecret(body.botToken.trim(), config.encryptionKey);
    }

    if (body.targetType !== undefined) {
      if (body.targetType !== 'channel' && body.targetType !== 'dm') {
        return reply.code(400).send({ error: 'targetType must be "channel" or "dm".' });
      }
      discordTargetType = body.targetType;
    }

    if (body.targetId === null || body.targetId === '') {
      discordTargetId = null;
    } else if (typeof body.targetId === 'string') {
      const trimmedId = body.targetId.trim();
      if (!isValidDiscordSnowflake(trimmedId)) {
        return reply.code(400).send({
          error: 'Invalid Discord ID. Expected a 17–20 digit channel or user snowflake ID.',
        });
      }
      discordTargetId = trimmedId;
    }

    const updated = repo.updateNotificationSettings({
      discordEnabled: body.enabled,
      discordBotTokenEnc,
      discordTargetType,
      discordTargetId,
      notifyOnSuccess: body.notifyOnSuccess,
    });
    repo.log('info', 'discord', 'Updated Discord bot notification settings.');

    let maskedBotToken: string | null = null;
    if (updated.discord_bot_token_enc && config.encryptionKey) {
      try {
        maskedBotToken = maskDiscordBotToken(
          decryptSecret(updated.discord_bot_token_enc, config.encryptionKey),
        );
      } catch {
        maskedBotToken = '**** (decryption error — verify APP_ENCRYPTION_KEY)';
      }
    }

    return {
      isConfigured: Boolean(updated.discord_bot_token_enc && updated.discord_target_id),
      hasBotToken: Boolean(updated.discord_bot_token_enc),
      maskedBotToken,
      targetType: updated.discord_target_type === 'dm' ? 'dm' : 'channel',
      targetId: updated.discord_target_id,
      enabled: Boolean(updated.discord_enabled),
      notifyOnSuccess: Boolean(updated.notify_on_success),
      updatedAt: updated.updated_at,
    };
  });

  app.post<{
    Body: {
      botToken?: string;
      targetType?: 'channel' | 'dm';
      targetId?: string;
    };
  }>('/api/notifications/discord/test', async (request, reply) => {
    try {
      await notifier.sendTest({
        botToken: request.body?.botToken,
        targetType: request.body?.targetType,
        targetId: request.body?.targetId,
      });
      return { ok: true, message: 'Test notification sent via Discord bot.' };
    } catch (err) {
      return reply.code(400).send({ error: redactSecrets(err instanceof Error ? err.message : String(err)) });
    }
  });

  // ---- Activity Logs ----
  app.get<{ Querystring: { level?: string; category?: string; limit?: string } }>(
    '/api/logs',
    async (request) => {
      const limit = request.query.limit ? Number(request.query.limit) : 150;
      const logs = repo.listLogs({
        level: request.query.level || undefined,
        category: request.query.category || undefined,
        limit: Number.isFinite(limit) ? limit : 150,
      });
      return { logs };
    },
  );

  // ---- Static SPA serving ----
  const webDistDir = deps.webDistDir ?? path.resolve(process.cwd(), 'dist/web');
  if (fs.existsSync(webDistDir)) {
    await app.register(fastifyStatic, {
      root: webDistDir,
      prefix: '/',
      wildcard: false,
    });
    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith('/api/')) {
        return reply.code(404).send({ error: 'API endpoint not found.' });
      }
      return reply.sendFile('index.html');
    });
  } else {
    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith('/api/')) {
        return reply.code(404).send({ error: 'API endpoint not found.' });
      }
      return reply
        .type('text/plain')
        .send('Containerbacker API is running. Run `npm run build` to build the web dashboard UI.');
    });
  }

  return app;
}
