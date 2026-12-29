import { describe, expect, it, vi } from 'vitest';
import type { CallbackOptions } from '../../src/oauth/callbackServer.ts';
import { chatgptProvider, parseChatGptUsage } from '../../src/providers/chatgpt.ts';
import { stubFetch } from '../helpers/fetch.ts';
import { loadFixture } from '../helpers/fixtures.ts';
import { httpGet, jsonResponse } from '../helpers/http.ts';
import { fakeLoginIO } from '../helpers/login.ts';

const fixture = loadFixture('chatgpt-usage');
const CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';

const jwt = (payload: Record<string, unknown>) =>
  ['h', Buffer.from(JSON.stringify(payload)).toString('base64url'), 's'].join('.');

const fetchMock = stubFetch();

/** OpenAI redirects only to port 1455. Two test runs at once cannot share it, so the tests listen elsewhere. */
const callbackPort = vi.hoisted(() => ({ requested: 0, used: 0 }));
vi.mock('../../src/oauth/callbackServer.ts', async (importOriginal) => {
  const { waitForOAuthCallback } = await importOriginal<typeof import('../../src/oauth/callbackServer.ts')>();
  const { freePort } = await import('../helpers/http.ts');
  callbackPort.used = await freePort();
  return {
    waitForOAuthCallback: (options: CallbackOptions) => {
      callbackPort.requested = options.port;
      return waitForOAuthCallback({ ...options, port: callbackPort.used });
    },
  };
});

describe('parseChatGptUsage', () => {
  it('maps windows and per-model availability', () => {
    expect(parseChatGptUsage(fixture)).toEqual({
      plan: 'pro',
      limits: [
        { label: 'Week', kind: 'weekly', percent: 100, severity: 'critical', resetsAt: new Date(1795205991 * 1000) },
        {
          label: 'gpt-6-astra',
          kind: 'model',
          percent: null,
          severity: 'critical',
          detail: 'blocked',
          resetsAt: new Date('2026-11-20T20:19:52.132766Z'),
        },
      ],
    });
  });

  it('lists the 5h window before the weekly one', () => {
    const { limits } = parseChatGptUsage({
      rate_limit: {
        primary_window: { used_percent: 10, limit_window_seconds: 604800, reset_at: 2 },
        secondary_window: { used_percent: 20, limit_window_seconds: 18000, reset_at: 1 },
      },
    });
    expect(limits.map((limit) => [limit.label, limit.kind, limit.percent])).toEqual([
      ['5h', 'session', 20],
      ['Week', 'weekly', 10],
    ]);
  });

  it('drops a reset timestamp that is out of range instead of producing an invalid date', () => {
    const { limits } = parseChatGptUsage({
      rate_limit: { primary_window: { used_percent: 5, limit_window_seconds: 18000, reset_at: 1e20 } },
    });
    expect(limits[0]!.resetsAt).toBeNull();
  });

  it('marks available models as normal without a reset', () => {
    const { limits } = parseChatGptUsage({ model_usage: { 'gpt-6': { available: true } } });
    expect(limits).toEqual([{ label: 'gpt-6', kind: 'model', percent: null, severity: 'normal', detail: 'available', resetsAt: null }]);
  });

  it('renders additional rate limits and skips entries of unexpected shape', () => {
    const { limits } = parseChatGptUsage({
      additional_rate_limits: [
        {
          limit_name: 'GPT-6 Pro',
          rate_limit: { primary_window: { used_percent: 40, limit_window_seconds: 604800, reset_at: 1 } },
        },
        'junk',
        { limit_name: 'No windows' },
      ],
    });
    expect(limits.map((limit) => [limit.label, limit.kind])).toEqual([['GPT-6 Pro Week', 'model']]);
  });

  it('tolerates empty and null payloads', () => {
    expect(parseChatGptUsage({})).toEqual({ limits: [] });
    expect(parseChatGptUsage(null)).toEqual({ limits: [] });
  });
});

describe('chatgptProvider.login', () => {
  it('accepts new tokens for the same subscription only', () => {
    const previous = { accountId: 'original', accessToken: 'old', refreshToken: 'old-rt', expiresAt: 0 };
    expect(chatgptProvider.sameSubscription!(previous, { ...previous, accessToken: 'new' })).toBe(true);
    expect(chatgptProvider.sameSubscription!(previous, { ...previous, accountId: 'different' })).toBe(false);
  });

  it('stops the browser callback on cancellation without exchanging a code', async () => {
    const controller = new AbortController();
    const io = fakeLoginIO({ signal: controller.signal, openUrl: () => controller.abort() });
    await expect(chatgptProvider.login(io)).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('runs the browser flow through the localhost:1455 callback', async () => {
    const accessToken = jwt({ exp: 1_800_000_000 });
    const idToken = jwt({
      email: 'me@example.com',
      'https://api.openai.com/auth': { chatgpt_account_id: 'acc-1' },
    });
    fetchMock.mockResolvedValue(jsonResponse({ access_token: accessToken, refresh_token: 'rt', id_token: idToken }));

    const io = fakeLoginIO({
      signal: new AbortController().signal,
      openUrl: (url) => {
        const state = new URL(url).searchParams.get('state');
        setImmediate(() => void httpGet(`http://localhost:${callbackPort.used}/auth/callback?code=c&state=${state}`));
      },
    });

    const result = await chatgptProvider.login(io);
    expect(callbackPort.requested).toBe(1455);

    const authorize = new URL(io.opened[0]!);
    expect(authorize.origin + authorize.pathname).toBe('https://auth.openai.com/oauth/authorize');
    expect(Object.fromEntries(authorize.searchParams)).toMatchObject({
      response_type: 'code',
      client_id: CLIENT_ID,
      redirect_uri: 'http://localhost:1455/auth/callback',
      scope: 'openid profile email offline_access',
      code_challenge_method: 'S256',
      id_token_add_organizations: 'true',
      codex_cli_simplified_flow: 'true',
      originator: 'codex_cli_rs',
    });

    const [tokenUrl, init] = fetchMock.mock.calls[0]!;
    expect(init.signal).toBe(io.signal);
    expect(tokenUrl).toBe('https://auth.openai.com/oauth/token');
    expect(init.headers).toMatchObject({ 'Content-Type': 'application/x-www-form-urlencoded' });
    const form = new URLSearchParams(init.body);
    expect(form.get('grant_type')).toBe('authorization_code');
    expect(form.get('code')).toBe('c');
    expect(form.get('redirect_uri')).toBe('http://localhost:1455/auth/callback');
    expect(form.get('client_id')).toBe(CLIENT_ID);
    expect(form.get('code_verifier')).toBeTruthy();

    expect(result).toEqual({
      credentials: { accessToken, refreshToken: 'rt', accountId: 'acc-1', expiresAt: 1_800_000_000_000 },
      identity: 'me@example.com',
    });
  });
});

describe('chatgptProvider.refresh', () => {
  const credentials = { accessToken: 'old', refreshToken: 'old-rt', accountId: 'acc-1', expiresAt: 0 };

  it('posts a JSON refresh_token grant and keeps the account id', async () => {
    const accessToken = jwt({ exp: 1_900_000_000 });
    fetchMock.mockResolvedValue(jsonResponse({ access_token: accessToken, refresh_token: 'new-rt' }));

    const signal = new AbortController().signal;
    const refreshed = await chatgptProvider.refresh(credentials, signal);
    expect(fetchMock.mock.calls[0]![1].signal).toBe(signal);

    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({
      client_id: CLIENT_ID,
      grant_type: 'refresh_token',
      refresh_token: 'old-rt',
      scope: 'openid profile email',
    });
    expect(refreshed).toEqual({ accessToken, refreshToken: 'new-rt', accountId: 'acc-1', expiresAt: 1_900_000_000_000 });
  });

  it('falls back to expires_in when the access token is not a JWT', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-18T22:00:00Z'), toFake: ['Date'] });
    try {
      fetchMock.mockResolvedValue(jsonResponse({ access_token: 'opaque', refresh_token: 'new-rt', expires_in: 3600 }));
      const refreshed = await chatgptProvider.refresh(credentials, new AbortController().signal);
      expect(refreshed.expiresAt).toBe(Date.parse('2026-11-18T23:00:00Z'));
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['is not a JWT', 'not-a-jwt'],
    ['does not hold JSON', 'a.bm90LWpzb24.c'],
    ['holds no claims', 'a.bnVsbA.c'],
    ['has an empty account id', jwt({ 'https://api.openai.com/auth': { chatgpt_account_id: '' } })],
  ])('keeps the rotated token and the account id when the id_token %s', async (_problem, idToken) => {
    const accessToken = jwt({ exp: 1_900_000_000 });
    fetchMock.mockResolvedValue(jsonResponse({ access_token: accessToken, refresh_token: 'new-rt', id_token: idToken }));
    const refreshed = await chatgptProvider.refresh(credentials, new AbortController().signal);
    expect(refreshed).toEqual({ accessToken, refreshToken: 'new-rt', accountId: 'acc-1', expiresAt: 1_900_000_000_000 });
  });

  it('keeps the rotated token when its expiry is unknown and refreshes it next time', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ access_token: 'opaque', refresh_token: 'new-rt' }));
    const refreshed = await chatgptProvider.refresh(credentials, new AbortController().signal);
    expect(refreshed).toMatchObject({ accessToken: 'opaque', refreshToken: 'new-rt', accountId: 'acc-1' });
    expect(chatgptProvider.needsRefresh(refreshed, new Date())).toBe(true);
  });

  it('rejects a response without an access token', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ refresh_token: 'new-rt', expires_in: 3600 }));
    await expect(chatgptProvider.refresh(credentials, new AbortController().signal)).rejects.toThrow('Unexpected ChatGPT token response');
  });
});

describe('chatgptProvider.fetchUsage', () => {
  const credentials = { accessToken: 'at', refreshToken: 'rt', accountId: 'acc-1', expiresAt: 0 };
  const signal = new AbortController().signal;

  it('sends bearer, account id and user agent headers', async () => {
    fetchMock.mockResolvedValue(jsonResponse(fixture));
    const snapshot = await chatgptProvider.fetchUsage(credentials, signal);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://chatgpt.com/backend-api/wham/usage');
    expect(init.headers).toMatchObject({
      Authorization: 'Bearer at',
      'ChatGPT-Account-Id': 'acc-1',
      'User-Agent': 'codex_cli_rs',
    });
    expect(snapshot.plan).toBe('pro');
  });
});
