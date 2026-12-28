import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/server/config.js';
import { encryptSecret } from '../../src/server/crypto.js';
import { initializeDatabase, openDatabase } from '../../src/server/db/index.js';
import type { CloudProviderId } from '../../src/server/db/repositories.js';
import { Repository } from '../../src/server/db/repositories.js';
import {
  ARCHIVE_FILENAME,
  CHECKSUMS_FILENAME,
  ChecksumMismatchError,
  MANIFEST_FILENAME,
} from '../../src/server/docker/manifest.js';
import { DockerService } from '../../src/server/docker/service.js';
import { DiscordNotifier } from '../../src/server/notifications/discord.js';
import { BackupOrchestrator } from '../../src/server/scheduler/orchestrator.js';
import { computeNextRunAt } from '../../src/server/scheduler/schedule-math.js';
import { TokenManager } from '../../src/server/storage/token-manager.js';
import type {
  CloudStorageProvider,
  UploadSnapshotInput,
  UploadSnapshotResult,
} from '../../src/server/storage/types.js';

function createMockCloudProvider(
  id: CloudProviderId,
  backingDir: string,
  options?: { failUpload?: boolean },
): CloudStorageProvider {
  const store = new Map<string, string>();
  return {
    id,
    displayName: id === 'google_drive' ? 'Google Drive' : 'OneDrive',
    isConfigured: () => true,
    getAuthUrl: () => 'https://example.test/auth',
    exchangeCodeForTokens: async () => ({
      accessToken: 'mock-access',
      refreshToken: 'mock-refresh',
      expiresAt: new Date(Date.now() + 3600_000),
    }),
    refreshAccessToken: async () => ({
      accessToken: 'mock-access-2',
      refreshToken: null,
      expiresAt: new Date(Date.now() + 3600_000),
    }),
    getAccountInfo: async () => ({ email: `${id}@example.test`, name: 'Test User' }),
    listFolders: async () => [],
    ensureFolder: async (_t, name) => ({ id: `${id}-root`, name, path: `/${name}` }),
    uploadSnapshot: async (input: UploadSnapshotInput): Promise<UploadSnapshotResult> => {
      if (options?.failUpload) {
        throw new Error(`Simulated ${id} upload outage`);
      }
      const relKey = input.containerFolderName
        ? `${input.containerFolderName}/${input.snapshotName}`
        : input.snapshotName;
      const folderDir = path.join(backingDir, id, ...relKey.split('/'));
      await fs.promises.mkdir(folderDir, { recursive: true });
      const files: Record<string, { id: string; size: number }> = {};
      let total = 0;
      for (const f of input.files) {
        const dest = path.join(folderDir, f.name);
        await fs.promises.copyFile(f.localPath, dest);
        const st = await fs.promises.stat(dest);
        files[f.name] = { id: `${id}:${relKey}:${f.name}`, size: st.size };
        total += st.size;
      }
      store.set(relKey, folderDir);
      return {
        remoteFolderId: relKey,
        remoteFolderPath: `${input.parentFolderPath.replace(/\/+$/, '')}/${relKey}`,
        files,
        totalBytesUploaded: total,
      };
    },
    listRemoteSnapshots: async () => [],
    downloadSnapshot: async (_t, folderId, destDir, fileNames = [ARCHIVE_FILENAME, MANIFEST_FILENAME, CHECKSUMS_FILENAME]) => {
      const srcDir = store.get(folderId);
      if (!srcDir) throw new Error('Mock snapshot not found');
      await fs.promises.mkdir(destDir, { recursive: true });
      const out: Record<string, string> = {};
      for (const name of fileNames) {
        const src = path.join(srcDir, name);
        if (fs.existsSync(src)) {
          const dest = path.join(destDir, name);
          await fs.promises.copyFile(src, dest);
          out[name] = dest;
        }
      }
      return out;
    },
    downloadRemoteFileText: async () => '',
    deleteSnapshot: async (_t, folderId) => {
      const srcDir = store.get(folderId);
      if (srcDir) await fs.promises.rm(srcDir, { recursive: true, force: true });
      store.delete(folderId);
    },
  };
}

describe('Docker backup -> verify -> redeploy round-trip (isolated container)', () => {
  const testName = `containerbacker-test-${Date.now()}`;
  const docker = new DockerService('/var/run/docker.sock');
  let workDir = '';
  let createdContainerId: string | null = null;
  let redeployedContainerId: string | null = null;

  afterAll(async () => {
    const client = docker.getClient();
    for (const id of [createdContainerId, redeployedContainerId]) {
      if (!id) continue;
      await client.getContainer(id).stop({ t: 2 }).catch(() => undefined);
      await client.getContainer(id).remove({ force: true }).catch(() => undefined);
    }
    if (workDir) {
      await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('backs up isolated container to /containerbacker/{name}/{timestamp}, handles partial failure alert, blocks tampered checksum, redeploys, and prunes cleanly', async () => {
    workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cb-roundtrip-'));
    const tempDir = path.join(workDir, 'staging');
    const mockCloudDir = path.join(workDir, 'cloud');
    const key = crypto.randomBytes(32);

    const config = loadConfig({
      APP_ENCRYPTION_KEY: key.toString('hex'),
      DATA_DIR: path.join(workDir, 'data'),
      BACKUP_TEMP_DIR: tempDir,
      DOCKER_HOST: '/var/run/docker.sock',
    });

    const db = openDatabase(':memory:');
    initializeDatabase(db, config, computeNextRunAt);
    const repo = new Repository(db);

    // Save mock Discord bot configuration
    const mockBotToken = ['MTAxMjM0NTY3ODkwMTIzNDU2Nzg', 'G1aBcD', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('.');
    const mockChannelId = '123456789012345678';
    const discordCalls: Array<{ url: string; auth: string; title: string }> = [];
    const mockDiscordFetch = vi.fn<typeof fetch>(async (url, init) => {
      const parsed = JSON.parse(String(init?.body)) as { embeds: Array<{ title: string }> };
      const headers = init?.headers as Record<string, string>;
      discordCalls.push({
        url: String(url),
        auth: headers?.Authorization ?? '',
        title: parsed.embeds[0]?.title ?? '',
      });
      return new Response(JSON.stringify({ id: 'mock-msg-id' }), { status: 200 });
    });
    repo.updateNotificationSettings({
      discordEnabled: true,
      discordBotTokenEnc: encryptSecret(mockBotToken, key),
      discordTargetType: 'channel',
      discordTargetId: mockChannelId,
    });

    // Connect mock Google Drive (succeeds) and mock OneDrive (fails first to test partial failure alert)
    const gdrive = createMockCloudProvider('google_drive', mockCloudDir, { failUpload: false });
    const onedrive = createMockCloudProvider('onedrive', mockCloudDir, { failUpload: true });
    for (const p of ['google_drive', 'onedrive'] as const) {
      repo.upsertCloudConnection({
        provider: p,
        accountEmail: `${p}@example.test`,
        accountName: 'Tester',
        accessTokenEnc: encryptSecret('access-tok', key),
        refreshTokenEnc: encryptSecret('refresh-tok', key),
        tokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
        folderId: `${p}-root`,
        folderName: 'containerbacker',
        folderPath: '/containerbacker',
      });
    }

    const tokens = new TokenManager(repo, config, { google_drive: gdrive, onedrive });
    const notifier = new DiscordNotifier(repo, config, {
      fetchImpl: mockDiscordFetch,
      sleep: async () => undefined,
    });
    const orchestrator = new BackupOrchestrator(repo, config, docker, tokens, notifier);

    // Pick an already-local tiny image so tests work offline without pulling
    const preferredImages = ['busybox:latest', 'alpine:latest', 'redis:7-alpine'];
    let chosenImage: string | null = null;
    for (const candidate of preferredImages) {
      try {
        await docker.getClient().getImage(candidate).inspect();
        chosenImage = candidate;
        break;
      } catch {
        // try next local image
      }
    }
    if (!chosenImage) {
      throw new Error(`No suitable local test image found among: ${preferredImages.join(', ')}`);
    }

    const created = await docker.getClient().createContainer({
      name: testName,
      Image: chosenImage,
      Entrypoint: ['sh', '-c'],
      Cmd: ['sleep 120'],
      Env: ['CB_TEST_VAR=hello_redeploy'],
      Labels: { 'cb.test.suite': 'roundtrip' },
    });
    createdContainerId = created.id;
    await created.start();

    // 1. Detect container
    const detected = await docker.listContainers();
    const found = detected.find((c) => c.name === testName);
    expect(found).toBeDefined();
    expect(found?.state).toBe('running');

    // 2. Run backup ONLY on this isolated test container
    const policy = repo.listPolicies()[0];
    const runResult = await orchestrator.runBackupForPolicy(policy.id, 'single_container', [created.id]);

    expect(runResult.status).toBe('partial'); // Google Drive OK, OneDrive failed
    expect(discordCalls).toHaveLength(1);
    expect(discordCalls[0].url).toBe(
      `https://discord.com/api/v10/channels/${mockChannelId}/messages`,
    );
    expect(discordCalls[0].auth).toBe(`Bot ${mockBotToken}`);
    expect(discordCalls[0].title).toContain(testName);

    // Temp staging directory MUST be empty after backup
    const leftoverTemp = await fs.promises.readdir(tempDir);
    expect(leftoverTemp).toEqual([]);

    const snap = repo.listSnapshots({ containerName: testName })[0];
    expect(snap).toBeDefined();
    expect(snap.status).toBe('partial');
    expect(snap.snapshotName).toMatch(
      new RegExp(`^${testName}/\\d{4}-\\d{2}-\\d{2}_\\d{2}-\\d{2}-\\d{2}Z$`),
    );
    const gdUpload = snap.uploads.find((u) => u.provider === 'google_drive');
    expect(gdUpload?.status).toBe('success');
    expect(gdUpload?.remoteFolderPath).toMatch(
      new RegExp(`^/containerbacker/${testName}/\\d{4}-\\d{2}-\\d{2}_\\d{2}-\\d{2}-\\d{2}Z$`),
    );
    expect(snap.uploads.find((u) => u.provider === 'onedrive')?.status).toBe('failed');

    // 3. Corrupted checksum must abort BEFORE touching Docker
    const corruptedDir = path.join(workDir, 'corrupted');
    await gdrive.downloadSnapshot('tok', gdUpload!.remoteFolderId!, corruptedDir);
    await fs.promises.appendFile(path.join(corruptedDir, ARCHIVE_FILENAME), 'TAMPER');
    await expect(
      docker.redeployFromBundle(corruptedDir, {
        conflictStrategy: 'abort',
        startAfterCreate: false,
      }),
    ).rejects.toBeInstanceOf(ChecksumMismatchError);

    // 4. Clean restore & redeploy after removing original container
    await docker.getClient().getContainer(created.id).stop({ t: 2 });
    await docker.getClient().getContainer(created.id).remove();
    createdContainerId = null;

    const restoreDir = path.join(workDir, 'restore');
    await gdrive.downloadSnapshot('tok', gdUpload!.remoteFolderId!, restoreDir);
    const redeployed = await docker.redeployFromBundle(restoreDir, {
      conflictStrategy: 'abort',
      startAfterCreate: true,
    });
    redeployedContainerId = redeployed.containerId;

    expect(redeployed.containerName).toBe(testName);
    expect(redeployed.started).toBe(true);

    const inspect = await docker.getClient().getContainer(redeployed.containerId).inspect();
    expect(inspect.State.Running).toBe(true);
    expect(inspect.Config.Env).toContain('CB_TEST_VAR=hello_redeploy');
    expect(inspect.Config.Labels?.['cb.test.suite']).toBe('roundtrip');
    expect(inspect.Config.Cmd).toEqual(['sleep 120']);

    // 5. Retention prune deletes nested remoteFolderId cleanly
    repo.updatePolicy(policy.id, { minBackupsToKeep: 0, retentionHours: 1 });
    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000).toISOString();
    db.prepare('UPDATE backup_snapshots SET created_at = ?, expires_at = ? WHERE id = ?').run(
      twoHoursAgo,
      twoHoursAgo,
      snap.id,
    );
    const pruneRes = await orchestrator.runRetentionPrune(policy.id);
    expect(pruneRes.prunedSnapshots).toBe(1);
    expect(pruneRes.remoteDeletesSucceeded).toBe(1);
    expect(pruneRes.errors).toEqual([]);
    expect(
      fs.existsSync(path.join(mockCloudDir, 'google_drive', ...gdUpload!.remoteFolderId!.split('/'))),
    ).toBe(false);

    db.close();
  });
});
