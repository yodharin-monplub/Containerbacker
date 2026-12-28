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

const GRAPH_API = 'https://graph.microsoft.com/v1.0';
// 10 MiB = 32 * 320 KiB (OneDrive requires chunk sizes to be exact multiples of 320 KiB)
export const ONEDRIVE_UPLOAD_CHUNK_SIZE = 32 * 320 * 1024;

interface GraphItem {
  id: string;
  name: string;
  size?: number;
  folder?: { childCount?: number };
  file?: { mimeType?: string };
  createdDateTime?: string;
  lastModifiedDateTime?: string;
  parentReference?: { id?: string; path?: string };
}

function cleanGraphPath(rawPath?: string, name?: string): string {
  if (!rawPath) return name ?? '/';
  const idx = rawPath.indexOf('root:');
  const base = idx >= 0 ? rawPath.slice(idx + 5) : rawPath;
  if (!name) return base || '/';
  return `${base.replace(/\/+$/, '')}/${name}`;
}

function normalizeFolderPath(p: string): string {
  const trimmed = p.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

export class OneDriveProvider implements CloudStorageProvider {
  readonly id = 'onedrive' as const;
  readonly displayName = 'OneDrive';

  private readonly retryOpts: RetryOptions;
  private readonly chunkSize: number;

  constructor(
    private readonly config: AppConfig['onedrive'],
    options?: { retry?: RetryOptions; chunkSize?: number },
  ) {
    this.retryOpts = options?.retry ?? {};
    this.chunkSize = options?.chunkSize ?? ONEDRIVE_UPLOAD_CHUNK_SIZE;
  }

  private get authBase(): string {
    return `https://login.microsoftonline.com/${encodeURIComponent(this.config.tenantId || 'common')}/oauth2/v2.0`;
  }

  isConfigured(): boolean {
    return this.config.configured;
  }

  getAuthUrl(state: string, codeChallenge: string): string {
    const params = new URLSearchParams({
      client_id: this.config.clientId,
      redirect_uri: this.config.redirectUri,
      response_type: 'code',
      response_mode: 'query',
      scope: 'Files.ReadWrite offline_access User.Read',
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      prompt: 'select_account',
    });
    return `${this.authBase}/authorize?${params.toString()}`;
  }

  async exchangeCodeForTokens(code: string, codeVerifier: string): Promise<OAuthTokens> {
    const body = new URLSearchParams({
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
      code,
      redirect_uri: this.config.redirectUri,
      grant_type: 'authorization_code',
      code_verifier: codeVerifier,
      scope: 'Files.ReadWrite offline_access User.Read',
    });
    const res = await fetchWithRetry(
      `${this.authBase}/token`,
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
        'onedrive',
        redactSecrets(data.error_description || data.error || `OneDrive token exchange failed (${res.status})`),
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
      scope: 'Files.ReadWrite offline_access User.Read',
    });
    const res = await fetchWithRetry(
      `${this.authBase}/token`,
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
        'onedrive',
        redactSecrets(data.error_description || data.error || `OneDrive token refresh failed (${res.status})`),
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
      `${GRAPH_API}/me?$select=displayName,mail,userPrincipalName`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
      this.retryOpts,
    );
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new ProviderAuthError(
        'onedrive',
        redactSecrets(`OneDrive profile fetch failed (${res.status}): ${txt.slice(0, 300)}`),
      );
    }
    const data = (await res.json()) as {
      displayName?: string;
      mail?: string;
      userPrincipalName?: string;
    };
    return {
      email: data.mail || data.userPrincipalName || null,
      name: data.displayName || null,
    };
  }

  private childrenUrl(parentId?: string): string {
    if (!parentId || parentId === 'root') {
      return `${GRAPH_API}/me/drive/root/children`;
    }
    return `${GRAPH_API}/me/drive/items/${encodeURIComponent(parentId)}/children`;
  }

  async listFolders(accessToken: string, parentId = 'root'): Promise<RemoteFolder[]> {
    const res = await fetchWithRetry(
      `${this.childrenUrl(parentId)}?$top=200&$select=id,name,folder,parentReference`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
      this.retryOpts,
    );
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(redactSecrets(`OneDrive listFolders failed (${res.status}): ${txt.slice(0, 300)}`));
    }
    const data = (await res.json()) as { value?: GraphItem[] };
    return (data.value ?? [])
      .filter((item) => Boolean(item.folder))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((item) => ({
        id: item.id,
        name: item.name,
        path: cleanGraphPath(item.parentReference?.path, item.name),
        parentId: item.parentReference?.id ?? parentId,
      }));
  }

  async ensureFolder(accessToken: string, name: string, parentId = 'root'): Promise<RemoteFolder> {
    const safeName = sanitizePathSegment(name, 100);
    const existing = await this.listFolders(accessToken, parentId);
    const found = existing.find((f) => f.name.toLowerCase() === safeName.toLowerCase());
    if (found) return found;

    const res = await fetchWithRetry(
      this.childrenUrl(parentId),
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: safeName,
          folder: {},
          '@microsoft.graph.conflictBehavior': 'replace',
        }),
      },
      this.retryOpts,
    );
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(redactSecrets(`OneDrive folder create failed (${res.status}): ${txt.slice(0, 300)}`));
    }
    const item = (await res.json()) as GraphItem;
    return {
      id: item.id,
      name: item.name,
      path: cleanGraphPath(item.parentReference?.path, item.name),
      parentId: item.parentReference?.id ?? parentId,
    };
  }

  private async uploadFileChunked(params: {
    accessToken: string;
    parentFolderId: string;
    fileName: string;
    localPath: string;
    onProgress?: (bytesUploaded: number, totalBytes: number) => void;
  }): Promise<{ id: string; size: number }> {
    const stat = await fs.promises.stat(params.localPath);
    const totalSize = stat.size;

    // Small files (< 4 MiB) can use simple PUT upload
    if (totalSize <= 4 * 1024 * 1024) {
      const data = await fs.promises.readFile(params.localPath);
      const putRes = await fetchWithRetry(
        `${GRAPH_API}/me/drive/items/${encodeURIComponent(params.parentFolderId)}:/${encodeURIComponent(params.fileName)}:/content`,
        {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${params.accessToken}`,
            'Content-Type': 'application/octet-stream',
          },
          body: new Uint8Array(data),
        },
        this.retryOpts,
      );
      if (!putRes.ok) {
        const txt = await putRes.text().catch(() => '');
        throw new Error(
          redactSecrets(`OneDrive simple upload failed (${putRes.status}) for ${params.fileName}: ${txt.slice(0, 300)}`),
        );
      }
      const item = (await putRes.json()) as GraphItem;
      params.onProgress?.(totalSize, totalSize);
      return { id: item.id, size: item.size ?? totalSize };
    }

    // Large files use createUploadSession with 320 KiB-aligned byte ranges
    const sessionRes = await fetchWithRetry(
      `${GRAPH_API}/me/drive/items/${encodeURIComponent(params.parentFolderId)}:/${encodeURIComponent(params.fileName)}:/createUploadSession`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${params.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          item: {
            '@microsoft.graph.conflictBehavior': 'replace',
            name: params.fileName,
          },
        }),
      },
      this.retryOpts,
    );
    if (!sessionRes.ok) {
      const txt = await sessionRes.text().catch(() => '');
      throw new Error(
        redactSecrets(`OneDrive upload session init failed (${sessionRes.status}): ${txt.slice(0, 300)}`),
      );
    }
    const session = (await sessionRes.json()) as { uploadUrl?: string };
    if (!session.uploadUrl) {
      throw new Error('OneDrive createUploadSession did not return an uploadUrl.');
    }

    let offset = 0;
    while (offset < totalSize) {
      const length = Math.min(this.chunkSize, totalSize - offset);
      const chunk = await readFileChunk(params.localPath, offset, length);
      const end = offset + length - 1;

      const chunkRes = await fetchWithRetry(
        session.uploadUrl,
        {
          method: 'PUT',
          headers: {
            'Content-Length': String(length),
            'Content-Range': `bytes ${offset}-${end}/${totalSize}`,
          },
          body: new Uint8Array(chunk),
        },
        this.retryOpts,
      );

      if (chunkRes.status === 202) {
        const body = (await chunkRes.json().catch(() => ({}))) as {
          nextExpectedRanges?: string[];
        };
        if (body.nextExpectedRanges?.[0]) {
          const nextStart = Number(body.nextExpectedRanges[0].split('-')[0]);
          offset = Number.isFinite(nextStart) && nextStart > offset ? nextStart : offset + length;
        } else {
          offset += length;
        }
        params.onProgress?.(offset, totalSize);
        continue;
      }

      if (chunkRes.status === 200 || chunkRes.status === 201) {
        const item = (await chunkRes.json()) as GraphItem;
        params.onProgress?.(totalSize, totalSize);
        return { id: item.id, size: item.size ?? totalSize };
      }

      const txt = await chunkRes.text().catch(() => '');
      throw new Error(
        redactSecrets(`OneDrive chunk upload failed (${chunkRes.status}) for ${params.fileName}: ${txt.slice(0, 300)}`),
      );
    }

    throw new Error(`OneDrive upload session ended unexpectedly for ${params.fileName}.`);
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
      const uploaded = await this.uploadFileChunked({
        accessToken: input.accessToken,
        parentFolderId: folder.id,
        fileName: file.name,
        localPath: file.localPath,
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

  private async listChildren(accessToken: string, folderId: string): Promise<GraphItem[]> {
    const res = await fetchWithRetry(
      `${this.childrenUrl(folderId)}?$top=200&$select=id,name,size,folder,file,createdDateTime,lastModifiedDateTime,parentReference`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
      this.retryOpts,
    );
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(redactSecrets(`OneDrive listChildren failed (${res.status}): ${txt.slice(0, 300)}`));
    }
    const data = (await res.json()) as { value?: GraphItem[] };
    return data.value ?? [];
  }

  private async buildRemoteSnapshot(
    accessToken: string,
    folder: GraphItem,
    children: GraphItem[],
    folderName: string,
    folderPath: string,
    fallbackContainerName: string | null,
  ): Promise<RemoteSnapshotInfo | null> {
    const fileMap: Record<string, { id: string; size?: number }> = {};
    for (const c of children) {
      if (!c.folder) {
        fileMap[c.name] = { id: c.id, size: c.size };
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
      provider: 'onedrive',
      folderId: folder.id,
      folderName,
      folderPath,
      createdAt: folder.createdDateTime ?? folder.lastModifiedDateTime ?? null,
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
    const topFolders = entries.filter((e) => Boolean(e.folder));
    const snapshots: RemoteSnapshotInfo[] = [];

    for (const topFolder of topFolders) {
      const topChildren = await this.listChildren(accessToken, topFolder.id);
      const directPath = topFolder.parentReference?.path
        ? cleanGraphPath(topFolder.parentReference.path, topFolder.name)
        : rootBase
          ? `${rootBase}/${topFolder.name}`
          : topFolder.name;
      const directSnap = await this.buildRemoteSnapshot(
        accessToken,
        topFolder,
        topChildren,
        topFolder.name,
        directPath,
        null,
      );
      if (directSnap) {
        snapshots.push(directSnap);
      }

      const subFolders = topChildren.filter((c) => Boolean(c.folder));
      for (const subFolder of subFolders) {
        const subChildren = await this.listChildren(accessToken, subFolder.id);
        const nestedName = `${topFolder.name}/${subFolder.name}`;
        const nestedPath = subFolder.parentReference?.path
          ? cleanGraphPath(subFolder.parentReference.path, subFolder.name)
          : rootBase
            ? `${rootBase}/${nestedName}`
            : nestedName;
        const nestedSnap = await this.buildRemoteSnapshot(
          accessToken,
          subFolder,
          subChildren,
          nestedName,
          nestedPath,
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
      `${GRAPH_API}/me/drive/items/${encodeURIComponent(fileId)}/content`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
      this.retryOpts,
    );
    if (!res.ok) {
      throw new Error(`OneDrive file download failed (${res.status})`);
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
        `${GRAPH_API}/me/drive/items/${encodeURIComponent(child.id)}/content`,
        { headers: { Authorization: `Bearer ${accessToken}` } },
        this.retryOpts,
      );
      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        throw new Error(
          redactSecrets(`OneDrive download failed for ${safeFile} (${res.status}): ${txt.slice(0, 300)}`),
        );
      }
      await streamResponseToFile(res, destPath);
      downloaded[safeFile] = destPath;
    }

    return downloaded;
  }

  async deleteSnapshot(accessToken: string, remoteFolderId: string): Promise<void> {
    const res = await fetchWithRetry(
      `${GRAPH_API}/me/drive/items/${encodeURIComponent(remoteFolderId)}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${accessToken}` },
      },
      this.retryOpts,
    );
    if (!res.ok && res.status !== 404 && res.status !== 204) {
      const txt = await res.text().catch(() => '');
      throw new Error(
        redactSecrets(`OneDrive delete snapshot failed (${res.status}): ${txt.slice(0, 300)}`),
      );
    }
  }
}
