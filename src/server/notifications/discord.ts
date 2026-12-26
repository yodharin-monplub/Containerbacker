import type { AppConfig } from '../config.js';
import {
  decryptSecret,
  isValidDiscordBotToken,
  isValidDiscordSnowflake,
  redactSecrets,
} from '../crypto.js';
import type { CloudProviderId, Repository } from '../db/repositories.js';
import { fetchWithRetry, type RetryOptions } from '../storage/http.js';

const DISCORD_API_BASE = 'https://discord.com/api/v10';
const DISCORD_USER_AGENT = 'Containerbacker (https://github.com/containerbacker, 1.0)';

export type DiscordTargetType = 'channel' | 'dm';

export interface FailureAlertPayload {
  containerName: string;
  imageRef: string;
  imageId: string;
  providers: CloudProviderId[];
  failedProviders?: CloudProviderId[];
  stage: 'inspect' | 'export' | 'checksum' | 'auth' | 'upload' | 'retention' | 'unknown';
  errorMessage: string;
  timezone?: string;
  timestamp?: Date;
  partialSuccess?: boolean;
  succeededProviders?: CloudProviderId[];
}

export interface SuccessSummaryPayload {
  runId: number;
  policyName: string;
  totalContainers: number;
  succeededContainers: number;
  totalBytes: number;
  targets: CloudProviderId[];
  timezone?: string;
  timestamp?: Date;
}

export interface DiscordEmbed {
  title: string;
  description?: string;
  color: number;
  fields: Array<{ name: string; value: string; inline?: boolean }>;
  timestamp: string;
  footer: { text: string };
}

export interface PostDiscordBotEmbedParams {
  botToken: string;
  targetType: DiscordTargetType;
  targetId: string;
  embed: DiscordEmbed;
}

function formatProviderLabel(id: CloudProviderId): string {
  return id === 'google_drive' ? 'Google Drive' : 'OneDrive';
}

function formatLocalTime(date: Date, timezone?: string): string {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone || 'UTC',
      dateStyle: 'medium',
      timeStyle: 'medium',
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

export function buildFailureEmbed(payload: FailureAlertPayload): DiscordEmbed {
  const ts = payload.timestamp ?? new Date();
  const safeError = redactSecrets(payload.errorMessage || 'Unknown error').slice(0, 950);
  const failedTargets =
    payload.failedProviders && payload.failedProviders.length > 0
      ? payload.failedProviders.map(formatProviderLabel).join(', ')
      : payload.providers.length > 0
        ? payload.providers.map(formatProviderLabel).join(', ')
        : 'None';

  const title = payload.partialSuccess
    ? `⚠️ Backup Partially Failed: ${payload.containerName}`
    : `🚨 Backup Failed: ${payload.containerName}`;

  const fields: DiscordEmbed['fields'] = [
    { name: 'Container', value: `\`${payload.containerName.slice(0, 200)}\``, inline: true },
    { name: 'Stage', value: `\`${payload.stage}\``, inline: true },
    {
      name: 'Image',
      value: `\`${payload.imageRef.slice(0, 120)}\`\n(${payload.imageId.slice(0, 19)})`,
      inline: false,
    },
    { name: 'Failed Provider(s)', value: failedTargets, inline: true },
  ];

  if (payload.succeededProviders && payload.succeededProviders.length > 0) {
    fields.push({
      name: 'Succeeded Provider(s)',
      value: payload.succeededProviders.map(formatProviderLabel).join(', '),
      inline: true,
    });
  }

  fields.push(
    {
      name: 'Timestamp (UTC)',
      value: ts.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC'),
      inline: true,
    },
    {
      name: `Timestamp (${payload.timezone || 'UTC'})`,
      value: formatLocalTime(ts, payload.timezone),
      inline: true,
    },
    {
      name: 'Error Reason',
      value: `\`\`\`\n${safeError}\n\`\`\``,
      inline: false,
    },
  );

  return {
    title,
    color: payload.partialSuccess ? 0xf59e0b : 0xef4444,
    fields,
    timestamp: ts.toISOString(),
    footer: { text: 'Containerbacker • Failure Alert' },
  };
}

export function buildSuccessEmbed(payload: SuccessSummaryPayload): DiscordEmbed {
  const ts = payload.timestamp ?? new Date();
  const mb = (payload.totalBytes / (1024 * 1024)).toFixed(2);
  return {
    title: `✅ Backup Completed: ${payload.policyName}`,
    color: 0x10b981,
    fields: [
      { name: 'Run ID', value: `#${payload.runId}`, inline: true },
      {
        name: 'Containers',
        value: `${payload.succeededContainers}/${payload.totalContainers}`,
        inline: true,
      },
      { name: 'Total Size', value: `${mb} MB`, inline: true },
      {
        name: 'Targets',
        value: payload.targets.map(formatProviderLabel).join(', ') || 'None',
        inline: true,
      },
      {
        name: `Finished (${payload.timezone || 'UTC'})`,
        value: formatLocalTime(ts, payload.timezone),
        inline: true,
      },
    ],
    timestamp: ts.toISOString(),
    footer: { text: 'Containerbacker • Backup Summary' },
  };
}

function formatDiscordApiError(status: number, body: string, context: string): string {
  const safeBody = redactSecrets(body.slice(0, 200));
  if (status === 401) {
    return `Discord API ${status} (${context}): Invalid or revoked bot token.`;
  }
  if (status === 403) {
    return `Discord API ${status} (${context}): Missing permissions (ensure the bot can View Channel, Send Messages, and Embed Links, or that DMs are allowed).`;
  }
  if (status === 404) {
    return `Discord API ${status} (${context}): Unknown channel or user ID.`;
  }
  return `Discord API ${status} (${context}): ${safeBody}`;
}

export async function postDiscordBotEmbed(
  params: PostDiscordBotEmbedParams,
  retryOpts: RetryOptions = {},
): Promise<void> {
  const botToken = params.botToken.trim();
  const targetId = params.targetId.trim();

  if (!isValidDiscordBotToken(botToken)) {
    throw new Error('Invalid Discord bot token.');
  }
  if (!isValidDiscordSnowflake(targetId)) {
    throw new Error('Invalid Discord target ID. Expected a 17–20 digit Discord snowflake ID.');
  }

  const headers: Record<string, string> = {
    Authorization: `Bot ${botToken}`,
    'Content-Type': 'application/json',
    'User-Agent': DISCORD_USER_AGENT,
  };

  let channelId = targetId;
  if (params.targetType === 'dm') {
    const dmRes = await fetchWithRetry(
      `${DISCORD_API_BASE}/users/@me/channels`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ recipient_id: targetId }),
      },
      { maxRetries: 2, baseDelayMs: 500, ...retryOpts },
    );
    if (!dmRes.ok) {
      const txt = await dmRes.text().catch(() => '');
      throw new Error(formatDiscordApiError(dmRes.status, txt, 'open DM channel'));
    }
    const dmData = (await dmRes.json()) as { id?: string };
    if (!dmData.id) {
      throw new Error('Discord API did not return a DM channel ID.');
    }
    channelId = dmData.id;
  }

  const msgRes = await fetchWithRetry(
    `${DISCORD_API_BASE}/channels/${encodeURIComponent(channelId)}/messages`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ embeds: [params.embed] }),
    },
    { maxRetries: 2, baseDelayMs: 500, ...retryOpts },
  );
  if (!msgRes.ok) {
    const txt = await msgRes.text().catch(() => '');
    throw new Error(formatDiscordApiError(msgRes.status, txt, 'send message'));
  }
}

export class DiscordNotifier {
  constructor(
    private readonly repo: Repository,
    private readonly config: Pick<AppConfig, 'encryptionKey'>,
    private readonly retryOpts: RetryOptions = {},
  ) {}

  private resolveBotConfig(): {
    enabled: boolean;
    notifyOnSuccess: boolean;
    botToken: string | null;
    targetType: DiscordTargetType;
    targetId: string | null;
  } {
    const settings = this.repo.getNotificationSettings();
    const targetType: DiscordTargetType = settings.discord_target_type === 'dm' ? 'dm' : 'channel';
    const targetId = settings.discord_target_id || null;

    if (!settings.discord_bot_token_enc || !this.config.encryptionKey) {
      return {
        enabled: Boolean(settings.discord_enabled),
        notifyOnSuccess: Boolean(settings.notify_on_success),
        botToken: null,
        targetType,
        targetId,
      };
    }
    try {
      const botToken = decryptSecret(settings.discord_bot_token_enc, this.config.encryptionKey);
      return {
        enabled: Boolean(settings.discord_enabled),
        notifyOnSuccess: Boolean(settings.notify_on_success),
        botToken,
        targetType,
        targetId,
      };
    } catch {
      return {
        enabled: Boolean(settings.discord_enabled),
        notifyOnSuccess: Boolean(settings.notify_on_success),
        botToken: null,
        targetType,
        targetId,
      };
    }
  }

  async notifyFailure(payload: FailureAlertPayload): Promise<boolean> {
    const { enabled, botToken, targetType, targetId } = this.resolveBotConfig();
    if (!enabled || !botToken || !targetId) return false;

    const embed = buildFailureEmbed(payload);
    try {
      await postDiscordBotEmbed({ botToken, targetType, targetId, embed }, this.retryOpts);
      this.repo.log('info', 'discord', `Sent failure alert for ${payload.containerName} (${payload.stage}).`);
      return true;
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      this.repo.log('error', 'discord', `Failed to deliver Discord alert: ${msg}`);
      return false;
    }
  }

  async notifySuccess(payload: SuccessSummaryPayload): Promise<boolean> {
    const { enabled, notifyOnSuccess, botToken, targetType, targetId } = this.resolveBotConfig();
    if (!enabled || !notifyOnSuccess || !botToken || !targetId) return false;

    const embed = buildSuccessEmbed(payload);
    try {
      await postDiscordBotEmbed({ botToken, targetType, targetId, embed }, this.retryOpts);
      return true;
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      this.repo.log('warn', 'discord', `Failed to deliver Discord success summary: ${msg}`);
      return false;
    }
  }

  async sendTest(override?: {
    botToken?: string;
    targetType?: DiscordTargetType;
    targetId?: string;
  }): Promise<void> {
    const current = this.resolveBotConfig();
    const botToken = override?.botToken?.trim() || current.botToken;
    const targetType = override?.targetType || current.targetType;
    const targetId = override?.targetId?.trim() || current.targetId;

    if (!botToken) {
      throw new Error('No Discord bot token is configured.');
    }
    if (!targetId) {
      throw new Error('No Discord target channel/user ID is configured.');
    }

    const now = new Date();
    const embed: DiscordEmbed = {
      title: '🔔 Containerbacker Test Notification',
      description: 'Discord bot failure alerts are connected and working properly.',
      color: 0x3b82f6,
      fields: [
        { name: 'Status', value: 'Connected', inline: true },
        {
          name: 'Delivery',
          value: targetType === 'dm' ? 'Direct Message' : 'Server Channel',
          inline: true,
        },
        {
          name: 'Timestamp (UTC)',
          value: now.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC'),
          inline: true,
        },
      ],
      timestamp: now.toISOString(),
      footer: { text: 'Containerbacker • Test Alert' },
    };
    await postDiscordBotEmbed({ botToken, targetType, targetId, embed }, this.retryOpts);
    this.repo.log(
      'info',
      'discord',
      `Sent test notification via Discord bot (${targetType === 'dm' ? 'DM' : 'channel'}).`,
    );
  }
}
