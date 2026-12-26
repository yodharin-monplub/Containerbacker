import { describe, expect, it, vi } from 'vitest';
import {
  buildFailureEmbed,
  postDiscordBotEmbed,
} from '../../src/server/notifications/discord.js';

const MOCK_BOT_TOKEN = ['MTAxMjM0NTY3ODkwMTIzNDU2Nzg', 'G1aBcD', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('.');
const MOCK_CHANNEL_ID = '123456789012345678';
const MOCK_USER_ID = '987654321098765432';

describe('Discord bot failure notifications', () => {
  it('builds rich failure embed with sanitized error and partial-failure context', () => {
    const embed = buildFailureEmbed({
      containerName: 'postgres_main',
      imageRef: 'postgres:16-alpine',
      imageId: 'sha256:38fc304aa5b1123456',
      providers: ['google_drive', 'onedrive'],
      failedProviders: ['onedrive'],
      succeededProviders: ['google_drive'],
      partialSuccess: true,
      stage: 'upload',
      errorMessage: 'HTTP 401 Bearer ya29.secret_token_value_here',
      timezone: 'Asia/Bangkok',
      timestamp: new Date('2026-12-25T10:00:00.000Z'),
    });

    expect(embed.title).toContain('Partially Failed');
    expect(embed.title).toContain('postgres_main');
    expect(embed.color).toBe(0xf59e0b);
    const errorField = embed.fields.find((f) => f.name === 'Error Reason');
    expect(errorField?.value).not.toContain('ya29.secret_token_value_here');
    expect(errorField?.value).toContain('[REDACTED]');
    const failedField = embed.fields.find((f) => f.name === 'Failed Provider(s)');
    expect(failedField?.value).toBe('OneDrive');
    const okField = embed.fields.find((f) => f.name === 'Succeeded Provider(s)');
    expect(okField?.value).toBe('Google Drive');
  });

  it('posts embed to server channel using Authorization: Bot and retries on 429', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response('rate limited', {
          status: 429,
          headers: { 'retry-after': '0' },
        }),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'msg-1' }), { status: 200 }));

    const embed = buildFailureEmbed({
      containerName: 'web',
      imageRef: 'nginx:alpine',
      imageId: 'sha256:1234567890abcdef',
      providers: ['google_drive'],
      stage: 'export',
      errorMessage: 'disk full',
    });

    await postDiscordBotEmbed(
      {
        botToken: MOCK_BOT_TOKEN,
        targetType: 'channel',
        targetId: MOCK_CHANNEL_ID,
        embed,
      },
      { fetchImpl: fetchMock, sleep: async () => undefined },
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe(`https://discord.com/api/v10/channels/${MOCK_CHANNEL_ID}/messages`);
    const headers = init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bot ${MOCK_BOT_TOKEN}`);
    const body = JSON.parse(String(init?.body)) as { embeds: unknown[] };
    expect(body.embeds).toHaveLength(1);
  });

  it('opens a DM channel via /users/@me/channels before posting when targetType is dm', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: '555666777888999000' }), { status: 200 }),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'dm-msg-1' }), { status: 200 }));

    const embed = buildFailureEmbed({
      containerName: 'api',
      imageRef: 'node:22-slim',
      imageId: 'sha256:abcdef1234567890',
      providers: ['onedrive'],
      stage: 'upload',
      errorMessage: 'network error',
    });

    await postDiscordBotEmbed(
      {
        botToken: MOCK_BOT_TOKEN,
        targetType: 'dm',
        targetId: MOCK_USER_ID,
        embed,
      },
      { fetchImpl: fetchMock, sleep: async () => undefined },
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe('https://discord.com/api/v10/users/@me/channels');
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
      recipient_id: MOCK_USER_ID,
    });
    expect(fetchMock.mock.calls[1][0]).toBe(
      'https://discord.com/api/v10/channels/555666777888999000/messages',
    );
  });
});
