import type { CloudProviderId } from '../db/repositories.js';

export interface OAuthTokens {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: Date | null;
}

export interface CloudAccountInfo {
  email: string | null;
  name: string | null;
}

export interface RemoteFolder {
  id: string;
  name: string;
  path: string;
  parentId?: string | null;
}

export interface RemoteSnapshotInfo {
  provider: CloudProviderId;
  folderId: string;
  folderName: string;
  folderPath: string;
  createdAt: string | null;
  archiveSizeBytes: number;
  containerName: string | null;
  imageRef: string | null;
  hasManifest: boolean;
  hasArchive: boolean;
  hasChecksums: boolean;
  files: Record<string, { id: string; size?: number }>;
}

export interface UploadSnapshotInput {
  accessToken: string;
  parentFolderId: string;
  parentFolderPath: string;
  containerFolderName?: string;
  snapshotName: string;
  files: Array<{
    name: string;
    localPath: string;
    mimeType: string;
  }>;
  onProgress?: (info: { fileName: string; bytesUploaded: number; totalBytes: number }) => void;
}

export interface UploadSnapshotResult {
  remoteFolderId: string;
  remoteFolderPath: string;
  files: Record<string, { id: string; size: number }>;
  totalBytesUploaded: number;
}

export class ProviderAuthError extends Error {
  constructor(
    public readonly provider: CloudProviderId,
    message: string,
  ) {
    super(message);
    this.name = 'ProviderAuthError';
  }
}

export interface CloudStorageProvider {
  readonly id: CloudProviderId;
  readonly displayName: string;
  isConfigured(): boolean;
  getAuthUrl(state: string, codeChallenge: string): string;
  exchangeCodeForTokens(code: string, codeVerifier: string): Promise<OAuthTokens>;
  refreshAccessToken(refreshToken: string): Promise<OAuthTokens>;
  getAccountInfo(accessToken: string): Promise<CloudAccountInfo>;
  listFolders(accessToken: string, parentId?: string): Promise<RemoteFolder[]>;
  ensureFolder(accessToken: string, name: string, parentId?: string): Promise<RemoteFolder>;
  uploadSnapshot(input: UploadSnapshotInput): Promise<UploadSnapshotResult>;
  listRemoteSnapshots(
    accessToken: string,
    rootFolderId: string,
    rootFolderPath?: string,
  ): Promise<RemoteSnapshotInfo[]>;
  downloadSnapshot(
    accessToken: string,
    remoteFolderId: string,
    destDir: string,
    fileNames?: string[],
  ): Promise<Record<string, string>>;
  downloadRemoteFileText(accessToken: string, fileId: string): Promise<string>;
  deleteSnapshot(accessToken: string, remoteFolderId: string): Promise<void>;
}
