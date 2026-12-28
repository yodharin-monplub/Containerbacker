import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig } from '../config.js';
import { redactSecrets, sanitizePathSegment } from '../crypto.js';
import {
  ARCHIVE_FILENAME,
  CHECKSUMS_FILENAME,
  MANIFEST_FILENAME,
} from '../docker/manifest.js';
import {
  fetchWithRetry,
  readFileChunk,
  streamResponseToFile,
  type RetryOptions,
} from './http.js';
import {
  ProviderAuthError,
  type CloudAccountInfo,
  type CloudStorageProvider,
  type OAuthTokens,
  type RemoteFolder,
  type RemoteSnapshotInfo,
  type UploadSnapshotInput,
  type UploadSnapshotResult,
} from './types.js';

const GOOGLE_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const GOOGLE_USERINFO_ENDPOINT = 'https://www.googleapis.com/oauth2/v3/userinfo';
const GOOGLE_DRIVE_API = 'https://www.googleapis.com/drive/v3';
const GOOGLE_DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

// 8 MiB (strictly a multiple of 256 KiB as required by Google Drive resumable uploads)
export const GOOGLE_UPLOAD_CHUNK_SIZE = 8 * 1024 * 1024;

interface DriveFileEntry {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  createdTime?: string;
  modifiedTime?: string;
  parents?: string[];
}

function escapeDriveQuery(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function normalizeFolderPath(p: string): string {
  const trimmed = p.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

export class GoogleDriveProvider implements CloudStorageProvider {
  readonly id = 'google_drive' as const;
  readonly displayName = 'Google Drive';

  private readonly retryOpts: RetryOptions;
  private readonly chunkSize: number;

  constructor(
    private readonly config: AppConfig['google'],
    options?: { retry?: RetryOptions; chunkSize?: number },
  ) {
    this.retryOpts = options?.retry ?? {};
    this.chunkSize = options?.chunkSize ?? GOOGLE_UPLOAD_CHUNK_SIZE;
  }

  isConfigured(): boolean {
    return this.config.configured;
  }

  getAuthUrl(state: string, codeChallenge: string): string {
    const params = new URLSearchParams({
      client_id: this.config.clientId,
      redirect_uri: this.config.redirectUri,
      response_type: 'code',
      scope:
        'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile',
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });
    return `${GOOGLE_AUTH_ENDPOINT}?${params.toString()}`;
  }

  async exchangeCodeForTokens(code: string, codeVerifier: string): Promise<OAuthTokens> {
    const body = new URLSearchParams({
      code,
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
      redirect_uri: this.config.redirectUri,
      grant_type: 'authorization_code',
      code_verifier: codeVerifier,
    });
    const res = await fetchWithRetry(
      GOOGLE_TOKEN_ENDPOINT,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      },
      this.retryOpts,
    );
    const data = (await res.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      error?: string;
      error_description?: string;
    };
    if (!res.ok || !data.access_token) {
      throw new ProviderAuthError(
        'google_drive',
        redactSecrets(data.error_description || data.error || `Google token exchange failed (${res.status})`),
      );
    }
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? null,
      expiresAt: data.expires_in ? new Date(Date.now() + data.expires_in * 1000) : null,
    };
  }

  async refreshAccessToken(refreshToken: string): Promise<OAuthTokens> {
    const body = new URLSearchParams({
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    });
    const res = await fetchWithRetry(
      GOOGLE_TOKEN_ENDPOINT,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      },
      this.retryOpts,
    );
    const data = (await res.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      error?: string;
      error_description?: string;
    };
    if (!res.ok || !data.access_token) {
      throw new ProviderAuthError(
        'google_drive',
        redactSecrets(data.error_description || data.error || `Google token refresh failed (${res.status})`),
      );
    }
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? null,
      expiresAt: data.expires_in ? new Date(Date.now() + data.expires_in * 1000) : null,
    };
  }

  async getAccountInfo(accessToken: string): Promise<CloudAccountInfo> {
    const res = await fetchWithRetry(
      GOOGLE_USERINFO_ENDPOINT,
      { headers: { Authorization: `Bearer ${accessToken}` } },
      this.retryOpts,
    );
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new ProviderAuthError(
        'google_drive',
        redactSecrets(`Google userinfo failed (${res.status}): ${txt.slice(0, 300)}`),
      );
    }
    const data = (await res.json()) as { email?: string; name?: string };
    return {
      email: data.email ?? null,
      name: data.name ?? null,
    };
  }

  async listFolders(accessToken: string, parentId = 'root'): Promise<RemoteFolder[]> {
    const q = `'${escapeDriveQuery(parentId)}' in parents and mimeType = '${FOLDER_MIME}' and trashed = false`;
    const params = new URLSearchParams({
      q,
      fields: 'files(id,name,mimeType,parents)',
      pageSize: '100',
      orderBy: 'name',
    });
    const res = await fetchWithRetry(
      `${GOOGLE_DRIVE_API}/files?${params.toString()}`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
      this.retryOpts,
    );
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(redactSecrets(`Google Drive listFolders failed (${res.status}): ${txt.slice(0, 300)}`));
    }
    const data = (await res.json()) as { files?: DriveFileEntry[] };
    return (data.files ?? []).map((f) => ({
      id: f.id,
      name: f.name,
      path: f.name,
      parentId: f.parents?.[0] ?? parentId,
    }));
  }

  async ensureFolder(accessToken: string, name: string, parentId = 'root'): Promise<RemoteFolder> {
    const safeName = sanitizePathSegment(name, 100);
    const q = `'${escapeDriveQuery(parentId)}' in parents and name = '${escapeDriveQuery(safeName)}' and mimeType = '${FOLDER_MIME}' and trashed = false`;
    const params = new URLSearchParams({ q, fields: 'files(id,name,parents)', pageSize: '5' });

    const searchRes = await fetchWithRetry(
      `${GOOGLE_DRIVE_API}/files?${params.toString()}`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
      this.retryOpts,
    );
    if (!searchRes.ok) {
      const txt = await searchRes.text().catch(() => '');
      throw new Error(redactSecrets(`Google Drive folder search failed (${searchRes.status}): ${txt.slice(0, 300)}`));
    }
    const searchData = (await searchRes.json()) as { files?: DriveFileEntry[] };
    if (searchData.files && searchData.files.length > 0) {
      const found = searchData.files[0];
      return {
        id: found.id,
        name: found.name,
        path: parentId === 'root' ? `/${found.name}` : found.name,
        parentId,
      };
    }

    const createRes = await fetchWithRetry(
      `${GOOGLE_DRIVE_API}/files?fields=id,name,parents`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: safeName,
          mimeType: FOLDER_MIME,
          parents: parentId ? [parentId] : undefined,
        }),
      },
      this.retryOpts,
    );
    if (!createRes.ok) {
      const txt = await createRes.text().catch(() => '');
      throw new Error(redactSecrets(`Google Drive folder create failed (${createRes.status}): ${txt.slice(0, 300)}`));
    }
    const created = (await createRes.json()) as DriveFileEntry;
    return {
      id: created.id,
      name: created.name,
      path: parentId === 'root' ? `/${created.name}` : created.name,
      parentId,
    };
  }

  private async uploadFileResumable(params: {
    accessToken: string;
    parentFolderId: string;
    fileName: string;
    localPath: string;
    mimeType: string;
    onProgress?: (bytesUploaded: number, totalBytes: number) => void;
  }): Promise<{ id: string; size: number }> {
    const stat = await fs.promises.stat(params.localPath);
    const totalSize = stat.size;

    const initRes = await fetchWithRetry(
      `${GOOGLE_DRIVE_UPLOAD_API}/files?uploadType=resumable&fields=id,size`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${params.accessToken}`,
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Type': params.mimeType,
          'X-Upload-Content-Length': String(totalSize),
        },
        body: JSON.stringify({
          name: params.fileName,
          parents: [params.parentFolderId],
        }),
      },
      this.retryOpts,
    );

    if (!initRes.ok) {
      const txt = await initRes.text().catch(() => '');
      throw new Error(
        redactSecrets(`Google Drive resumable session init failed (${initRes.status}): ${txt.slice(0, 300)}`),
      );
    }

    const sessionUri = initRes.headers.get('location');
    if (!sessionUri) {
      throw new Error('Google Drive resumable upload did not return a Location header.');
    }

    if (totalSize === 0) {
      const emptyRes = await fetchWithRetry(
        sessionUri,
        {
          method: 'PUT',
          headers: {
            'Content-Length': '0',
            'Content-Range': 'bytes */0',
          },
        },
        this.retryOpts,
      );
      if (!emptyRes.ok) {
        throw new Error(`Google Drive empty upload failed (${emptyRes.status})`);
      }
      const data = (await emptyRes.json()) as { id: string; size?: string };
      return { id: data.id, size: 0 };
    }

    let offset = 0;
    while (offset < totalSize) {
      const length = Math.min(this.chunkSize, totalSize - offset);
      const chunk = await readFileChunk(params.localPath, offset, length);
      const end = offset + length - 1;

      const chunkRes = await fetchWithRetry(
        sessionUri,
        {
          method: 'PUT',
          headers: {
            'Content-Length': String(length),
            'Content-Range': `bytes ${offset}-${end}/${totalSize}`,
            'Content-Type': params.mimeType,
          },
          body: new Uint8Array(chunk),
        },
        this.retryOpts,
      );

      if (chunkRes.status === 308) {
        const rangeHeader = chunkRes.headers.get('range');
        if (rangeHeader) {
          const m = rangeHeader.match(/bytes=0-(\d+)/);
          offset = m ? Number(m[1]) + 1 : offset + length;
        } else {
          offset += length;
        }
        await chunkRes.body?.cancel().catch(() => undefined);
        params.onProgress?.(offset, totalSize);
        continue;
      }

      if (chunkRes.status === 200 || chunkRes.status === 201) {
        const data = (await chunkRes.json()) as { id: string; size?: string };
        params.onProgress?.(totalSize, totalSize);
        return {
          id: data.id,
          size: data.size ? Number(data.size) : totalSize,
        };
      }

      const txt = await chunkRes.text().catch(() => '');
      throw new Error(
        redactSecrets(
          `Google Drive chunk upload failed (${chunkRes.status}) for ${params.fileName}: ${txt.slice(0, 300)}`,
        ),
      );
    }

    throw new Error(`Google Drive resumable upload ended unexpectedly for ${params.fileName}.`);
  }

  async uploadSnapshot(input: UploadSnapshotInput): Promise<UploadSnapshotResult> {
    let targetParentId = input.parentFolderId;
    let targetParentPath = normalizeFolderPath(input.parentFolderPath);
    if (input.containerFolderName) {
      const containerFolder = await this.ensureFolder(
        input.accessToken,
        input.containerFolderName,
        targetParentId,
      );
      targetParentId = containerFolder.id;
      targetParentPath = `${targetParentPath}/${containerFolder.name}`;
    }

    const folder = await this.ensureFolder(input.accessToken, input.snapshotName, targetParentId);
    const files: Record<string, { id: string; size: number }> = {};
    let totalBytesUploaded = 0;

    for (const file of input.files) {
      const uploaded = await this.uploadFileResumable({
        accessToken: input.accessToken,
        parentFolderId: folder.id,
        fileName: file.name,
        localPath: file.localPath,
        mimeType: file.mimeType,
        onProgress: (bytesUploaded, totalBytes) => {
          input.onProgress?.({ fileName: file.name, bytesUploaded, totalBytes });
        },
      });
      files[file.name] = uploaded;
      totalBytesUploaded += uploaded.size;
    }

    return {
      remoteFolderId: folder.id,
      remoteFolderPath: `${targetParentPath}/${folder.name}`,
      files,
      totalBytesUploaded,
    };
  }

  private async listChildren(accessToken: string, folderId: string): Promise<DriveFileEntry[]> {
    const q = `'${escapeDriveQuery(folderId)}' in parents and trashed = false`;
    const params = new URLSearchParams({
      q,
      fields: 'files(id,name,mimeType,size,createdTime,modifiedTime)',
      pageSize: '200',
      orderBy: 'createdTime desc',
    });
    const res = await fetchWithRetry(
      `${GOOGLE_DRIVE_API}/files?${params.toString()}`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
      this.retryOpts,
    );
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(redactSecrets(`Google Drive listChildren failed (${res.status}): ${txt.slice(0, 300)}`));
    }
    const data = (await res.json()) as { files?: DriveFileEntry[] };
    return data.files ?? [];
  }

  private async buildRemoteSnapshot(
    accessToken: string,
    folder: DriveFileEntry,
    children: DriveFileEntry[],
    folderName: string,
    folderPath: string,
    fallbackContainerName: string | null,
  ): Promise<RemoteSnapshotInfo | null> {
    const fileMap: Record<string, { id: string; size?: number }> = {};
    for (const c of children) {
      if (c.mimeType !== FOLDER_MIME) {
        fileMap[c.name] = {
          id: c.id,
          size: c.size ? Number(c.size) : undefined,
        };
      }
    }
    const hasArchive = Boolean(fileMap[ARCHIVE_FILENAME]);
    const hasManifest = Boolean(fileMap[MANIFEST_FILENAME]);
    const hasChecksums = Boolean(fileMap[CHECKSUMS_FILENAME]);
    if (!hasArchive && !hasManifest) return null;

    let containerName: string | null = fallbackContainerName;
    let imageRef: string | null = null;
    if (hasManifest) {
      try {
        const text = await this.downloadRemoteFileText(accessToken, fileMap[MANIFEST_FILENAME].id);
        const parsed = JSON.parse(text) as { containerName?: string; image?: { ref?: string } };
        containerName = parsed.containerName ?? fallbackContainerName;
        imageRef = parsed.image?.ref ?? null;
      } catch {
        // Leave fallback if unreadable
      }
    }

    return {
      provider: 'google_drive',
      folderId: folder.id,
      folderName,
      folderPath,
      createdAt: folder.createdTime ?? folder.modifiedTime ?? null,
      archiveSizeBytes: fileMap[ARCHIVE_FILENAME]?.size ?? 0,
      containerName,
      imageRef,
      hasManifest,
      hasArchive,
      hasChecksums,
      files: fileMap,
    };
  }

  async listRemoteSnapshots(
    accessToken: string,
    rootFolderId: string,
    rootFolderPath = '',
  ): Promise<RemoteSnapshotInfo[]> {
    const rootBase = normalizeFolderPath(rootFolderPath);
    const entries = await this.listChildren(accessToken, rootFolderId);
    const topFolders = entries.filter((e) => e.mimeType === FOLDER_MIME);
    const snapshots: RemoteSnapshotInfo[] = [];

    for (const topFolder of topFolders) {
      const topChildren = await this.listChildren(accessToken, topFolder.id);
      const directSnap = await this.buildRemoteSnapshot(
        accessToken,
        topFolder,
        topChildren,
        topFolder.name,
        rootBase ? `${rootBase}/${topFolder.name}` : topFolder.name,
        null,
      );
      if (directSnap) {
        snapshots.push(directSnap);
      }

      const subFolders = topChildren.filter((c) => c.mimeType === FOLDER_MIME);
      for (const subFolder of subFolders) {
        const subChildren = await this.listChildren(accessToken, subFolder.id);
        const nestedName = `${topFolder.name}/${subFolder.name}`;
        const nestedSnap = await this.buildRemoteSnapshot(
          accessToken,
          subFolder,
          subChildren,
          nestedName,
          rootBase ? `${rootBase}/${nestedName}` : nestedName,
          topFolder.name,
        );
        if (nestedSnap) {
          snapshots.push(nestedSnap);
        }
      }
    }

    return snapshots.sort(
      (a, b) =>
        (b.createdAt ?? '').localeCompare(a.createdAt ?? '') ||
        b.folderName.localeCompare(a.folderName),
    );
  }

  async downloadRemoteFileText(accessToken: string, fileId: string): Promise<string> {
    const res = await fetchWithRetry(
      `${GOOGLE_DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
      this.retryOpts,
    );
    if (!res.ok) {
      throw new Error(`Google Drive file download failed (${res.status})`);
    }
    return res.text();
  }

  async downloadSnapshot(
    accessToken: string,
    remoteFolderId: string,
    destDir: string,
    fileNames = [ARCHIVE_FILENAME, MANIFEST_FILENAME, CHECKSUMS_FILENAME],
  ): Promise<Record<string, string>> {
    await fs.promises.mkdir(destDir, { recursive: true });
    const children = await this.listChildren(accessToken, remoteFolderId);
    const wanted = new Set(fileNames);
    const downloaded: Record<string, string> = {};

    for (const child of children) {
      if (!wanted.has(child.name)) continue;
      const safeFile = path.basename(child.name);
      const destPath = path.join(destDir, safeFile);
      const res = await fetchWithRetry(
        `${GOOGLE_DRIVE_API}/files/${encodeURIComponent(child.id)}?alt=media`,
        { headers: { Authorization: `Bearer ${accessToken}` } },
        this.retryOpts,
      );
      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        throw new Error(
          redactSecrets(`Google Drive download failed for ${safeFile} (${res.status}): ${txt.slice(0, 300)}`),
        );
      }
      await streamResponseToFile(res, destPath);
      downloaded[safeFile] = destPath;
    }

    return downloaded;
  }

  async deleteSnapshot(accessToken: string, remoteFolderId: string): Promise<void> {
    const res = await fetchWithRetry(
      `${GOOGLE_DRIVE_API}/files/${encodeURIComponent(remoteFolderId)}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${accessToken}` },
      },
      this.retryOpts,
    );
    // 404 means already deleted; treat idempotently
    if (!res.ok && res.status !== 404 && res.status !== 204) {
      const txt = await res.text().catch(() => '');
      throw new Error(
        redactSecrets(`Google Drive delete snapshot failed (${res.status}): ${txt.slice(0, 300)}`),
      );
    }
  }
}
