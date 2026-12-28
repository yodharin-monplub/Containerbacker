import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/server/config.js';
import { encryptSecret } from '../../src/server/crypto.js';
import { initializeDatabase, openDatabase } from '../../src/server/db/index.js';
import { Repository } from '../../src/server/db/repositories.js';
import { formatBackupFolderTimestamp } from '../../src/server/docker/service.js';
import { computeNextRunAt } from '../../src/server/scheduler/schedule-math.js';
import { GoogleDriveProvider } from '../../src/server/storage/google-drive.js';
import { OneDriveProvider } from '../../src/server/storage/onedrive.js';
import {
  DEFAULT_BACKUP_ROOT_FOLDER,
  TokenManager,
} from '../../src/server/storage/token-manager.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.promises.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('cloud storage providers (mocked HTTP)', () => {
  it('GoogleDriveProvider creates /containerbacker/{container}/{timestamp} and uploads resumable chunks', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cb-gd-'));
    tempDirs.push(dir);
    const filePath = path.join(dir, 'image.tar.gz');
    const total = 600 * 1024; // 600 KiB with 256 KiB chunk size -> 3 chunks
    await fs.promises.writeFile(filePath, Buffer.alloc(total, 0x42));

    const chunkRanges: string[] = [];
    const createdFolders: Array<{ name: string; parents?: string[] }> = [];
    let chunkCall = 0;
    let firstPutRetried = false;

    const mockFetch = vi.fn<typeof fetch>(async (url, init) => {
      const u = String(url);
      // 1. ensureFolder search -> empty
      if (u.includes('/drive/v3/files?q=')) {
        return new Response(JSON.stringify({ files: [] }), { status: 200 });
      }
      // 2. ensureFolder create
      if (u.includes('/drive/v3/files?fields=') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { name: string; parents?: string[] };
        createdFolders.push(body);
        const id = createdFolders.length === 1 ? 'container-folder-1' : 'snap-folder-1';
        return new Response(JSON.stringify({ id, name: body.name, parents: body.parents }), {
          status: 200,
        });
      }
      // 3. init resumable session
      if (u.includes('/upload/drive/v3/files?uploadType=resumable')) {
        return new Response('', {
          status: 200,
          headers: { location: 'https://upload.example/session/123' },
        });
      }
      // 4. chunk PUTs
      if (u === 'https://upload.example/session/123' && init?.method === 'PUT') {
        const range = new Headers(init.headers).get('Content-Range') || '';
        if (!firstPutRetried) {
          firstPutRetried = true;
          return new Response('temporary outage', { status: 503 });
        }
        chunkRanges.push(range);
        chunkCall++;
        if (chunkCall < 3) {
          const endByte = range.match(/-(\d+)\//)?.[1] ?? '0';
          return new Response('', { status: 308, headers: { range: `bytes=0-${endByte}` } });
        }
        return new Response(JSON.stringify({ id: 'file-1', size: String(total) }), { status: 200 });
      }
      return new Response('unexpected', { status: 500 });
    });

    const provider = new GoogleDriveProvider(
      {
        clientId: 'cid',
        clientSecret: 'csec',
        redirectUri: 'http://localhost:3080/api/auth/google/callback',
        configured: true,
      },
      {
        chunkSize: 256 * 1024,
        retry: { fetchImpl: mockFetch, sleep: async () => undefined },
      },
    );

    const res = await provider.uploadSnapshot({
      accessToken: 'tok',
      parentFolderId: 'root-folder-id',
      parentFolderPath: '/containerbacker',
      containerFolderName: 'nginx_web',
      snapshotName: '2026-12-27_13-08-40Z',
      files: [{ name: 'image.tar.gz', localPath: filePath, mimeType: 'application/gzip' }],
    });

    expect(createdFolders).toEqual([
      {
        name: 'nginx_web',
        mimeType: 'application/vnd.google-apps.folder',
        parents: ['root-folder-id'],
      },
      {
        name: '2026-12-27_13-08-40Z',
        mimeType: 'application/vnd.google-apps.folder',
        parents: ['container-folder-1'],
      },
    ]);
    expect(res.remoteFolderId).toBe('snap-folder-1');
    expect(res.remoteFolderPath).toBe('/containerbacker/nginx_web/2026-12-27_13-08-40Z');
    expect(res.files['image.tar.gz']).toEqual({ id: 'file-1', size: total });
    expect(chunkRanges).toEqual([
      `bytes 0-${256 * 1024 - 1}/${total}`,
      `bytes ${256 * 1024}-${512 * 1024 - 1}/${total}`,
      `bytes ${512 * 1024}-${total - 1}/${total}`,
    ]);
  });

  it('OneDriveProvider creates /containerbacker/{container}/{timestamp} and uploads chunked session', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cb-od-'));
    tempDirs.push(dir);
    const filePath = path.join(dir, 'image.tar.gz');
    const total = 4 * 1024 * 1024 + 1024; // slightly > 4 MiB
    await fs.promises.writeFile(filePath, Buffer.alloc(total, 0x55));

    const chunkRanges: string[] = [];
    const createdFolders: Array<{ parentUrl: string; name: string }> = [];
    const mockFetch = vi.fn<typeof fetch>(async (url, init) => {
      const u = String(url);
      if (u.includes('/children?$top=200')) {
        return new Response(JSON.stringify({ value: [] }), { status: 200 });
      }
      if (u.endsWith('/children') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { name: string };
        createdFolders.push({ parentUrl: u, name: body.name });
        const isContainer = createdFolders.length === 1;
        return new Response(
          JSON.stringify({
            id: isContainer ? 'od-container-1' : 'od-snap-1',
            name: body.name,
            folder: { childCount: 0 },
            parentReference: {
              path: isContainer
                ? '/drive/root:/containerbacker'
                : '/drive/root:/containerbacker/nginx_web',
            },
          }),
          { status: 201 },
        );
      }
      if (u.includes('createUploadSession')) {
        return new Response(JSON.stringify({ uploadUrl: 'https://onedrive.upload/session/abc' }), {
          status: 200,
        });
      }
      if (u === 'https://onedrive.upload/session/abc' && init?.method === 'PUT') {
        const range = new Headers(init.headers).get('Content-Range') || '';
        chunkRanges.push(range);
        if (chunkRanges.length === 1) {
          const endByte = Number(range.match(/-(\d+)\//)?.[1] ?? '0');
          return new Response(
            JSON.stringify({ nextExpectedRanges: [`${endByte + 1}-${total - 1}`] }),
            { status: 202 },
          );
        }
        return new Response(JSON.stringify({ id: 'od-file-1', size: total }), { status: 201 });
      }
      return new Response('unexpected', { status: 500 });
    });

    const provider = new OneDriveProvider(
      {
        clientId: 'cid',
        clientSecret: 'csec',
        tenantId: 'common',
        redirectUri: 'http://localhost:3080/api/auth/onedrive/callback',
        configured: true,
      },
      {
        chunkSize: 8 * 320 * 1024, // 2.5 MiB (multiple of 320 KiB)
        retry: { fetchImpl: mockFetch, sleep: async () => undefined },
      },
    );

    const res = await provider.uploadSnapshot({
      accessToken: 'tok',
      parentFolderId: 'root-folder-id',
      parentFolderPath: '/containerbacker',
      containerFolderName: 'nginx_web',
      snapshotName: '2026-12-27_13-08-40Z',
      files: [{ name: 'image.tar.gz', localPath: filePath, mimeType: 'application/gzip' }],
    });

    expect(createdFolders).toHaveLength(2);
    expect(createdFolders[0].parentUrl).toContain('/items/root-folder-id/children');
    expect(createdFolders[0].name).toBe('nginx_web');
    expect(createdFolders[1].parentUrl).toContain('/items/od-container-1/children');
    expect(createdFolders[1].name).toBe('2026-12-27_13-08-40Z');
    expect(res.remoteFolderId).toBe('od-snap-1');
    expect(res.remoteFolderPath).toBe('/containerbacker/nginx_web/2026-12-27_13-08-40Z');
    expect(res.files['image.tar.gz'].id).toBe('od-file-1');
    expect(chunkRanges).toHaveLength(2);
    expect(chunkRanges[1].endsWith(`-${total - 1}/${total}`)).toBe(true);
  });

  it('GoogleDriveProvider.listRemoteSnapshots discovers both nested and legacy flat snapshots newest-first', async () => {
    const folderMime = 'application/vnd.google-apps.folder';
    const childrenByFolder: Record<string, Array<Record<string, unknown>>> = {
      'root-id': [
        {
          id: 'container-nginx',
          name: 'nginx_web',
          mimeType: folderMime,
          createdTime: '2026-12-27T13:08:40.000Z',
        },
        {
          id: 'legacy-folder',
          name: 'legacy_app_20261226T080000Z_abc123',
          mimeType: folderMime,
          createdTime: '2026-12-26T08:00:00.000Z',
        },
      ],
      'container-nginx': [
        {
          id: 'snap-nested',
          name: '2026-12-27_13-08-40Z',
          mimeType: folderMime,
          createdTime: '2026-12-27T13:08:40.000Z',
        },
      ],
      'snap-nested': [
        { id: 'n-arch', name: 'image.tar.gz', mimeType: 'application/gzip', size: '2048' },
        { id: 'n-man', name: 'manifest.json', mimeType: 'application/json', size: '128' },
        { id: 'n-sum', name: 'checksums.sha256', mimeType: 'text/plain', size: '96' },
      ],
      'legacy-folder': [
        { id: 'l-arch', name: 'image.tar.gz', mimeType: 'application/gzip', size: '1024' },
        { id: 'l-man', name: 'manifest.json', mimeType: 'application/json', size: '120' },
        { id: 'l-sum', name: 'checksums.sha256', mimeType: 'text/plain', size: '96' },
      ],
    };
    const fileText: Record<string, string> = {
      'n-man': JSON.stringify({ containerName: 'nginx_web', image: { ref: 'nginx:1.27' } }),
      'l-man': JSON.stringify({ containerName: 'legacy_app', image: { ref: 'alpine:3.20' } }),
    };

    const mockFetch = vi.fn<typeof fetch>(async (url) => {
      const u = new URL(String(url));
      if (u.searchParams.get('alt') === 'media') {
        const fileId = u.pathname.split('/').pop() || '';
        return new Response(fileText[fileId] ?? '{}', { status: 200 });
      }
      const q = u.searchParams.get('q') || '';
      const parentMatch = q.match(/'([^']+)' in parents/);
      const parentId = parentMatch?.[1] || '';
      return new Response(JSON.stringify({ files: childrenByFolder[parentId] ?? [] }), {
        status: 200,
      });
    });

    const provider = new GoogleDriveProvider(
      {
        clientId: 'cid',
        clientSecret: 'csec',
        redirectUri: 'http://localhost:3080/api/auth/google/callback',
        configured: true,
      },
      { retry: { fetchImpl: mockFetch, sleep: async () => undefined } },
    );

    const snaps = await provider.listRemoteSnapshots('tok', 'root-id', '/containerbacker');
    expect(snaps).toHaveLength(2);
    expect(snaps[0]).toMatchObject({
      folderId: 'snap-nested',
      folderName: 'nginx_web/2026-12-27_13-08-40Z',
      folderPath: '/containerbacker/nginx_web/2026-12-27_13-08-40Z',
      containerName: 'nginx_web',
      imageRef: 'nginx:1.27',
      archiveSizeBytes: 2048,
      hasArchive: true,
      hasManifest: true,
      hasChecksums: true,
    });
    expect(snaps[1]).toMatchObject({
      folderId: 'legacy-folder',
      folderName: 'legacy_app_20261226T080000Z_abc123',
      folderPath: '/containerbacker/legacy_app_20261226T080000Z_abc123',
      containerName: 'legacy_app',
      imageRef: 'alpine:3.20',
      archiveSizeBytes: 1024,
    });
  });

  it('OneDriveProvider.listRemoteSnapshots discovers both nested and legacy flat snapshots newest-first', async () => {
    const childrenByFolder: Record<string, Array<Record<string, unknown>>> = {
      'root-id': [
        {
          id: 'od-legacy',
          name: 'legacy_app_20261226T080000Z_abc123',
          folder: { childCount: 3 },
          createdDateTime: '2026-12-26T08:00:00.000Z',
          parentReference: { path: '/drive/root:/containerbacker' },
        },
        {
          id: 'od-container-nginx',
          name: 'nginx_web',
          folder: { childCount: 1 },
          createdDateTime: '2026-12-27T13:08:40.000Z',
          parentReference: { path: '/drive/root:/containerbacker' },
        },
      ],
      'od-container-nginx': [
        {
          id: 'od-snap-nested',
          name: '2026-12-27_13-08-40Z',
          folder: { childCount: 3 },
          createdDateTime: '2026-12-27T13:08:40.000Z',
          parentReference: { path: '/drive/root:/containerbacker/nginx_web' },
        },
      ],
      'od-snap-nested': [
        { id: 'on-arch', name: 'image.tar.gz', size: 4096 },
        { id: 'on-man', name: 'manifest.json', size: 128 },
        { id: 'on-sum', name: 'checksums.sha256', size: 96 },
      ],
      'od-legacy': [
        { id: 'ol-arch', name: 'image.tar.gz', size: 1024 },
        { id: 'ol-man', name: 'manifest.json', size: 120 },
        { id: 'ol-sum', name: 'checksums.sha256', size: 96 },
      ],
    };
    const fileText: Record<string, string> = {
      'on-man': JSON.stringify({ containerName: 'nginx_web', image: { ref: 'nginx:1.27' } }),
      'ol-man': JSON.stringify({ containerName: 'legacy_app', image: { ref: 'alpine:3.20' } }),
    };

    const mockFetch = vi.fn<typeof fetch>(async (url) => {
      const u = String(url);
      if (u.endsWith('/content')) {
        const match = u.match(/\/items\/([^/]+)\/content$/);
        const fileId = decodeURIComponent(match?.[1] || '');
        return new Response(fileText[fileId] ?? '{}', { status: 200 });
      }
      const match = u.match(/\/items\/([^/]+)\/children/);
      const parentId = decodeURIComponent(match?.[1] || '');
      return new Response(JSON.stringify({ value: childrenByFolder[parentId] ?? [] }), {
        status: 200,
      });
    });

    const provider = new OneDriveProvider(
      {
        clientId: 'cid',
        clientSecret: 'csec',
        tenantId: 'common',
        redirectUri: 'http://localhost:3080/api/auth/onedrive/callback',
        configured: true,
      },
      { retry: { fetchImpl: mockFetch, sleep: async () => undefined } },
    );

    const snaps = await provider.listRemoteSnapshots('tok', 'root-id', '/containerbacker');
    expect(snaps).toHaveLength(2);
    expect(snaps[0]).toMatchObject({
      folderId: 'od-snap-nested',
      folderName: 'nginx_web/2026-12-27_13-08-40Z',
      folderPath: '/containerbacker/nginx_web/2026-12-27_13-08-40Z',
      containerName: 'nginx_web',
      imageRef: 'nginx:1.27',
      archiveSizeBytes: 4096,
    });
    expect(snaps[1]).toMatchObject({
      folderId: 'od-legacy',
      folderName: 'legacy_app_20261226T080000Z_abc123',
      folderPath: '/containerbacker/legacy_app_20261226T080000Z_abc123',
      containerName: 'legacy_app',
      imageRef: 'alpine:3.20',
      archiveSizeBytes: 1024,
    });
  });

  it('TokenManager.ensureTargetFolder defaults root folder to /containerbacker', async () => {
    const key = crypto.randomBytes(32);
    const config = loadConfig({ APP_ENCRYPTION_KEY: key.toString('hex') });
    const db = openDatabase(':memory:');
    initializeDatabase(db, config, computeNextRunAt);
    const repo = new Repository(db);

    repo.upsertCloudConnection({
      provider: 'google_drive',
      accountEmail: 'user@example.test',
      accountName: 'User',
      accessTokenEnc: encryptSecret('access-tok', key),
      refreshTokenEnc: encryptSecret('refresh-tok', key),
      tokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });

    const ensureFolder = vi.fn(async (_token: string, name: string) => ({
      id: 'cb-root-id',
      name,
      path: `/${name}`,
    }));
    const mockProvider = {
      id: 'google_drive' as const,
      displayName: 'Google Drive',
      isConfigured: () => true,
      getAuthUrl: () => '',
      exchangeCodeForTokens: async () => ({ accessToken: '', refreshToken: null, expiresAt: null }),
      refreshAccessToken: async () => ({ accessToken: '', refreshToken: null, expiresAt: null }),
      getAccountInfo: async () => ({ email: null, name: null }),
      listFolders: async () => [],
      ensureFolder,
      uploadSnapshot: async () => {
        throw new Error('unused');
      },
      listRemoteSnapshots: async () => [],
      downloadSnapshot: async () => ({}),
      downloadRemoteFileText: async () => '',
      deleteSnapshot: async () => undefined,
    };

    const tm = new TokenManager(repo, config, {
      google_drive: mockProvider,
      onedrive: { ...mockProvider, id: 'onedrive', displayName: 'OneDrive' },
    });

    const folder = await tm.ensureTargetFolder('google_drive', 'access-tok');
    expect(DEFAULT_BACKUP_ROOT_FOLDER).toBe('containerbacker');
    expect(ensureFolder).toHaveBeenCalledWith('access-tok', 'containerbacker');
    expect(folder).toEqual({
      id: 'cb-root-id',
      name: 'containerbacker',
      path: '/containerbacker',
    });

    db.close();
  });

  it('formatBackupFolderTimestamp formats UTC date and time safely for cloud folders', () => {
    expect(formatBackupFolderTimestamp(new Date('2026-12-27T13:08:40.000Z'))).toBe(
      '2026-12-27_13-08-40Z',
    );
  });
});
