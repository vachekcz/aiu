import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildClaudeAuthorizeUrl, claudeProvider, parseClaudeUsage } from '../../src/providers/claude.ts';
import { stubFetch } from '../helpers/fetch.ts';
import { loadFixture } from '../helpers/fixtures.ts';
import { jsonResponse } from '../helpers/http.ts';
import { fakeLoginIO, type FakeLoginIO } from '../helpers/login.ts';

const fixture = loadFixture('claude-usage');
const NOW = new Date('2026-11-18T22:00:00Z');

const fetchMock = stubFetch({ now: NOW });

describe('parseClaudeUsage', () => {
  it('maps the limits array to labelled limits', () => {
    expect(parseClaudeUsage(fixture).limits).toEqual([
      { label: '5h', kind: 'session', percent: 80, severity: 'warning', resetsAt: new Date('2026-11-18T23:20:00Z') },
      { label: 'Week (all)', kind: 'weekly', percent: 70, severity: 'normal', resetsAt: new Date('2026-11-20T18:00:00Z') },
      { label: 'Week (Fable)', kind: 'model', percent: 100, severity: 'critical', resetsAt: new Date('2026-11-20T18:00:00Z') },
    ]);
  });

  it('labels unknown kinds by kind and derives severity from percent when missing', () => {
    const { limits } = parseClaudeUsage({ limits: [{ kind: 'monthly_x', percent: 85 }] });
    expect(limits).toEqual([{ label: 'monthly_x', percent: 85, severity: 'critical', resetsAt: null }]);
  });

  it('falls back to the group when the kind is unknown', () => {
    const { limits } = parseClaudeUsage({
      limits: [
        { kind: 'five_hour', group: 'session', percent: 10 },
        { kind: 'weekly', group: 'weekly', percent: 20, scope: null },
        { kind: 'weekly_model', group: 'weekly', percent: 30, scope: { model: { display_name: 'Fable' } } },
        { kind: 'weekly_model', group: 'weekly', percent: 40, scope: { model: { display_name: 'Opus' } } },
        { kind: 'weekly_surface', group: 'weekly', percent: 50, scope: { surface: 'web' } },
      ],
    });
    expect(limits.map((limit) => [limit.label, limit.kind])).toEqual([
      ['five_hour', 'session'],
      ['weekly', 'weekly'],
      ['Week (Fable)', 'model'],
      ['Week (Opus)', 'model'],
      ['weekly_surface', undefined],
    ]);
  });

  it('ignores an unknown severity value', () => {
    const { limits } = parseClaudeUsage({ limits: [{ kind: 'session', percent: 10, severity: 'purple' }] });
    expect(limits[0]?.severity).toBe('normal');
  });

  it('falls back to legacy five_hour / seven_day fields without a limits array', () => {
    const { limits } = parseClaudeUsage({ five_hour: fixture.five_hour, seven_day: fixture.seven_day, limits: null });
    expect(limits.map((limit) => [limit.label, limit.kind, limit.percent])).toEqual([
      ['5h', 'session', 80],
      ['Week (all)', 'weekly', 70],
    ]);
  });

  it('tolerates empty and null payloads', () => {
    expect(parseClaudeUsage({})).toEqual({ limits: [] });
    expect(parseClaudeUsage(null)).toEqual({ limits: [] });
  });

  it('skips entries without a numeric percent', () => {
    expect(parseClaudeUsage({ limits: [{ kind: 'session' }, 'junk'] })).toEqual({ limits: [] });
  });
});

describe('buildClaudeAuthorizeUrl', () => {
  it('builds the Claude Code compatible authorize URL', () => {
    const url = new URL(buildClaudeAuthorizeUrl('ch', 'st'));
    expect(url.origin + url.pathname).toBe('https://claude.com/cai/oauth/authorize');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      code: 'true',
      client_id: '9d1c250a-e61b-44d9-88ed-5944d1962f5e',
      response_type: 'code',
      redirect_uri: 'https://platform.claude.com/oauth/code/callback',
      scope: 'user:profile',
      code_challenge: 'ch',
      code_challenge_method: 'S256',
      state: 'st',
    });
  });

  it('fills in the e-mail when it is known', () => {
    const url = new URL(buildClaudeAuthorizeUrl('ch', 'st', 'me+work@example.com'));
    expect(url.searchParams.get('login_hint')).toBe('me+work@example.com');
  });
});

/** Pastes a code built from the state in the URL that the login opened or copied. */
function pastes(code: (state: string) => string): FakeLoginIO {
  const io: FakeLoginIO = fakeLoginIO({ answers: [() => code(new URL((io.opened[0] ?? io.copied[0])!).searchParams.get('state')!)] });
  return io;
}

describe('claudeProvider.login', () => {
  it('does not open a browser for an already cancelled login', async () => {
    const io = pastes(() => '');
    await expect(claudeProvider.login({ ...io, signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' });
    expect(io.opened).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not submit a pasted code after cancellation', async () => {
    const controller = new AbortController();
    const io = pastes((state) => {
      controller.abort();
      return `thecode#${state}`;
    });
    await expect(claudeProvider.login({ ...io, signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe('for a known e-mail', () => {
    const signIn = async (io: FakeLoginIO) => {
      fetchMock.mockResolvedValue(jsonResponse({ access_token: 'at', refresh_token: 'rt', expires_in: 28800 }));
      await claudeProvider.login({ ...io, loginHint: 'me@example.com' });
      return io.printed.join('\n');
    };

    it('copies the link for a private window instead of opening the browser, which may use another account', async () => {
      const io = pastes((state) => `thecode#${state}`);
      const printed = await signIn(io);
      expect(io.opened).toEqual([]);
      expect(io.copied).toEqual([expect.stringContaining('login_hint=me%40example.com')]);
      // Private windows share one session, so an open one may still be signed in to the previous account.
      expect(printed).toMatch(/link is copied\. Close any private browser windows, paste it into a new one and sign in as me@example\.com\./);
      expect(printed).toMatch(/e-mails you a link, open it in that window too/);
      expect(printed).toContain(io.copied[0]);
    });

    it('asks to copy the link by hand when the clipboard does not work', async () => {
      const io = pastes((state) => `thecode#${state}`);
      const { copy } = io;
      io.copy = async (text) => (await copy(text), false);
      const printed = await signIn(io);
      expect(io.opened).toEqual([]);
      expect(printed).toMatch(/^Copy the link below\. Close any private browser windows, paste it into a new one/);
      expect(printed).not.toContain('copied');
      expect(printed).toContain(io.copied[0]);
    });
  });

  it('exchanges the pasted code for tokens', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        access_token: 'at',
        refresh_token: 'rt',
        expires_in: 28800,
        account: { email_address: 'me@example.com' },
      }),
    );
    const io = pastes((state) => `thecode#${state}`);

    const { signal } = new AbortController();
    const result = await claudeProvider.login({ ...io, signal });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(init.signal).toBe(signal);
    expect(url).toBe('https://platform.claude.com/v1/oauth/token');
    const body = JSON.parse(init.body);
    const authorizeParams = new URL(io.opened[0]!).searchParams;
    expect(body).toMatchObject({
      grant_type: 'authorization_code',
      code: 'thecode',
      redirect_uri: 'https://platform.claude.com/oauth/code/callback',
      client_id: '9d1c250a-e61b-44d9-88ed-5944d1962f5e',
      state: authorizeParams.get('state'),
    });
    expect(createHash('sha256').update(body.code_verifier).digest('base64url')).toBe(
      authorizeParams.get('code_challenge'),
    );
    expect(result).toEqual({
      credentials: { accessToken: 'at', refreshToken: 'rt', expiresAt: NOW.getTime() + 28800 * 1000 },
      identity: 'me@example.com',
    });
  });

  it('accepts a login whose expiry is unknown and refreshes it at the next use', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ access_token: 'at', refresh_token: 'rt' }));
    const { credentials } = await claudeProvider.login(pastes((state) => `thecode#${state}`));
    expect(credentials).toMatchObject({ accessToken: 'at', refreshToken: 'rt' });
    expect(claudeProvider.needsRefresh(credentials, NOW)).toBe(true);
  });

  it('remembers when the login itself ends, if the server says so', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ access_token: 'at', refresh_token: 'rt', expires_in: 28800, refresh_token_expires_in: 2_592_000 }));
    const { credentials } = await claudeProvider.login(pastes((state) => `thecode#${state}`));
    expect(claudeProvider.loginEndsAt!(credentials)).toEqual(new Date(NOW.getTime() + 2_592_000_000));
  });

  it('rejects a pasted code with a different state', async () => {
    await expect(claudeProvider.login(pastes(() => 'thecode#other'))).rejects.toThrow('OAuth state mismatch');
  });

  it('asks for the whole pasted code when the state part is missing', async () => {
    await expect(claudeProvider.login(pastes(() => 'thecode'))).rejects.toThrow('including the part after "#"');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('claudeProvider.refresh', () => {
  const credentials = { accessToken: 'old', refreshToken: 'old-rt', expiresAt: 0 };

  it('posts a refresh_token grant and keeps the old refresh token when none is returned', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ access_token: 'new', expires_in: 3600 }));
    const signal = new AbortController().signal;
    const refreshed = await claudeProvider.refresh(credentials, signal);
    expect(fetchMock.mock.calls[0]![1].signal).toBe(signal);

    const body = JSON.parse(fetchMock.mock.calls[0]![1].body);
    expect(body).toEqual({
      grant_type: 'refresh_token',
      refresh_token: 'old-rt',
      client_id: '9d1c250a-e61b-44d9-88ed-5944d1962f5e',
    });
    // No scope: the server then keeps what the login granted. Asking for more fails with invalid_scope.
    expect(body).not.toHaveProperty('scope');
    expect(refreshed).toEqual({ accessToken: 'new', refreshToken: 'old-rt', expiresAt: NOW.getTime() + 3600_000 });
  });

  it('keeps the rotated token when its expiry is unknown and refreshes it next time', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ access_token: 'new', refresh_token: 'new-rt' }));
    const refreshed = await claudeProvider.refresh(credentials, new AbortController().signal);
    expect(refreshed).toMatchObject({ accessToken: 'new', refreshToken: 'new-rt' });
    expect(claudeProvider.needsRefresh(refreshed, NOW)).toBe(true);
  });

  it.each([
    ['takes the new end of the login', { refresh_token_expires_in: 60 }, NOW.getTime() + 60_000],
    ['keeps the known end when the response has none', {}, 5_000],
  ])('%s', async (_name, fields, end) => {
    fetchMock.mockResolvedValue(jsonResponse({ access_token: 'new', expires_in: 3600, ...fields }));
    const refreshed = await claudeProvider.refresh({ ...credentials, loginEndsAt: 5_000 }, new AbortController().signal);
    expect(claudeProvider.loginEndsAt!(refreshed)).toEqual(new Date(end));
  });

  it('does not make up an end of the login', () => {
    expect(claudeProvider.loginEndsAt!(credentials)).toBeUndefined();
  });

  it('rejects a response without an access token', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ refresh_token: 'new-rt', expires_in: 3600 }));
    await expect(claudeProvider.refresh(credentials, new AbortController().signal)).rejects.toThrow('Unexpected Claude token response');
  });
});

describe('claudeProvider.needsRefresh', () => {
  it('refreshes one minute before expiry', () => {
    const base = { accessToken: 'a', refreshToken: 'r' };
    expect(claudeProvider.needsRefresh({ ...base, expiresAt: NOW.getTime() + 60_000 }, NOW)).toBe(true);
    expect(claudeProvider.needsRefresh({ ...base, expiresAt: NOW.getTime() + 61_000 }, NOW)).toBe(false);
  });
});

describe('claudeProvider.fetchUsage', () => {
  const credentials = { accessToken: 'at', refreshToken: 'rt', expiresAt: 0 };
  const signal = new AbortController().signal;

  it('sends the bearer token and beta header', async () => {
    fetchMock.mockResolvedValue(jsonResponse(fixture));
    const snapshot = await claudeProvider.fetchUsage(credentials, signal);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://api.anthropic.com/api/oauth/usage');
    expect(init.headers).toMatchObject({ Authorization: 'Bearer at', 'anthropic-beta': 'oauth-2025-04-20' });
    expect(snapshot.limits).toHaveLength(3);
  });

  it('throws a descriptive error on other HTTP failures', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}, 500));
    await expect(claudeProvider.fetchUsage(credentials, signal)).rejects.toThrow('Claude usage HTTP 500');
  });
});
