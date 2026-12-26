import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GoogleDriveProvider } from '../../src/server/storage/google-drive.js';
import { OneDriveProvider } from '../../src/server/storage/onedrive.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.promises.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('cloud storage providers (mocked HTTP)', () => {
  it('GoogleDriveProvider performs resumable multi-chunk upload (308 -> 200) and retries 503', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cb-gd-'));
    tempDirs.push(dir);
    const filePath = path.join(dir, 'image.tar.gz');
    const total = 600 * 1024; // 600 KiB with 256 KiB chunk size -> 3 chunks
    await fs.promises.writeFile(filePath, Buffer.alloc(total, 0x42));

    const chunkRanges: string[] = [];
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
        return new Response(JSON.stringify({ id: 'snap-folder-1', name: 'snap1' }), { status: 200 });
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
      parentFolderId: 'root',
      parentFolderPath: '/Containerbacker',
      snapshotName: 'snap1',
      files: [{ name: 'image.tar.gz', localPath: filePath, mimeType: 'application/gzip' }],
    });

    expect(res.remoteFolderId).toBe('snap-folder-1');
    expect(res.files['image.tar.gz']).toEqual({ id: 'file-1', size: total });
    expect(chunkRanges).toEqual([
      `bytes 0-${256 * 1024 - 1}/${total}`,
      `bytes ${256 * 1024}-${512 * 1024 - 1}/${total}`,
      `bytes ${512 * 1024}-${total - 1}/${total}`,
    ]);
  });

  it('OneDriveProvider performs chunked createUploadSession upload (202 -> 201) for >4MiB files', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cb-od-'));
    tempDirs.push(dir);
    const filePath = path.join(dir, 'image.tar.gz');
    const total = 4 * 1024 * 1024 + 1024; // slightly > 4 MiB
    await fs.promises.writeFile(filePath, Buffer.alloc(total, 0x55));

    const chunkRanges: string[] = [];
    const mockFetch = vi.fn<typeof fetch>(async (url, init) => {
      const u = String(url);
      if (u.includes('/children?$top=200')) {
        return new Response(JSON.stringify({ value: [] }), { status: 200 });
      }
      if (u.endsWith('/children') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            id: 'od-snap-1',
            name: 'snap1',
            folder: { childCount: 0 },
            parentReference: { path: '/drive/root:/Containerbacker' },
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
      parentFolderPath: '/Containerbacker',
      snapshotName: 'snap1',
      files: [{ name: 'image.tar.gz', localPath: filePath, mimeType: 'application/gzip' }],
    });

    expect(res.remoteFolderId).toBe('od-snap-1');
    expect(res.files['image.tar.gz'].id).toBe('od-file-1');
    expect(chunkRanges).toHaveLength(2);
    expect(chunkRanges[1].endsWith(`-${total - 1}/${total}`)).toBe(true);
  });
});
