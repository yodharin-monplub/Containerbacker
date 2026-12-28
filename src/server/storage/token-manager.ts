import type { AppConfig } from '../config.js';
import { decryptSecret, encryptSecret, redactSecrets } from '../crypto.js';
import type { CloudProviderId, Repository } from '../db/repositories.js';
import { ProviderAuthError, type CloudStorageProvider } from './types.js';

const EXPIRY_BUFFER_MS = 5 * 60 * 1000;
export const DEFAULT_BACKUP_ROOT_FOLDER = 'containerbacker';

function normalizeRootPath(rawPath: string | null | undefined, fallbackName: string): string {
  const cleaned = (rawPath || '').trim().replace(/\/+$/, '');
  if (!cleaned) {
    return `/${fallbackName.replace(/^\/+|\/+$/g, '')}`;
  }
  return cleaned.startsWith('/') ? cleaned : `/${cleaned}`;
}

export class TokenManager {
  constructor(
    private readonly repo: Repository,
    private readonly config: AppConfig,
    private readonly providers: Record<CloudProviderId, CloudStorageProvider>,
  ) {}

  getProvider(providerId: CloudProviderId): CloudStorageProvider {
    return this.providers[providerId];
  }

  async getValidAccessToken(providerId: CloudProviderId): Promise<string> {
    const conn = this.repo.getCloudConnection(providerId);
    if (!conn) {
      throw new ProviderAuthError(providerId, `${this.providers[providerId].displayName} is not connected.`);
    }
    if (!this.config.encryptionKey) {
      throw new ProviderAuthError(
        providerId,
        'APP_ENCRYPTION_KEY is missing; cannot decrypt stored OAuth tokens.',
      );
    }

    const expiresAtMs = conn.token_expires_at ? Date.parse(conn.token_expires_at) : 0;
    const accessFresh =
      conn.access_token_enc && (!expiresAtMs || expiresAtMs - Date.now() > EXPIRY_BUFFER_MS);

    if (accessFresh && conn.access_token_enc) {
      return decryptSecret(conn.access_token_enc, this.config.encryptionKey);
    }

    if (!conn.refresh_token_enc) {
      const msg = `${this.providers[providerId].displayName} access token expired and no refresh token is stored. Please sign in again.`;
      this.repo.setCloudConnectionError(providerId, msg);
      throw new ProviderAuthError(providerId, msg);
    }

    try {
      const refreshToken = decryptSecret(conn.refresh_token_enc, this.config.encryptionKey);
      const refreshed = await this.providers[providerId].refreshAccessToken(refreshToken);
      const accessEnc = encryptSecret(refreshed.accessToken, this.config.encryptionKey);
      const refreshEnc = refreshed.refreshToken
        ? encryptSecret(refreshed.refreshToken, this.config.encryptionKey)
        : null;

      this.repo.updateCloudTokens(
        providerId,
        accessEnc,
        refreshEnc,
        refreshed.expiresAt ? refreshed.expiresAt.toISOString() : null,
      );
      return refreshed.accessToken;
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      this.repo.setCloudConnectionError(providerId, msg);
      throw new ProviderAuthError(providerId, `Token refresh failed: ${msg}`);
    }
  }

  async ensureTargetFolder(providerId: CloudProviderId, accessToken: string): Promise<{
    id: string;
    name: string;
    path: string;
  }> {
    const conn = this.repo.getCloudConnection(providerId);
    if (conn?.folder_id && conn.folder_name) {
      return {
        id: conn.folder_id,
        name: conn.folder_name,
        path: normalizeRootPath(conn.folder_path, conn.folder_name),
      };
    }
    const created = await this.providers[providerId].ensureFolder(
      accessToken,
      DEFAULT_BACKUP_ROOT_FOLDER,
    );
    const folder = {
      id: created.id,
      name: created.name,
      path: normalizeRootPath(created.path, created.name),
    };
    this.repo.setCloudFolder(providerId, folder);
    return folder;
  }
}
