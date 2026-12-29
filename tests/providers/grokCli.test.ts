import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { collectGrokCliUsage, mergeGrokCliUsage, parseGrokCliBilling, parseGrokCliPlan } from '../../src/providers/grokCli.ts';
import { loadFixture } from '../helpers/fixtures.ts';
import { jsonResponse } from '../helpers/http.ts';

const billingFixture = loadFixture('grok-cli-billing');
const PERIOD_END = new Date('2026-12-16T13:46:48.882+00:00');
const TOKEN = 'cli-access-token';
const EMAIL = 'me@example.com';

const fetchMock = vi.fn<typeof fetch>();
let home: string;

function authFile(entries: Record<string, unknown>): Promise<void> {
  return writeFile(join(home, 'auth.json'), JSON.stringify(entries));
}

const session = (overrides: Record<string, unknown> = {}) => ({
  key: TOKEN,
  email: EMAIL,
  expires_at: '2026-12-12T14:00:00Z',
  ...overrides,
});

function collect() {
  return collectGrokCliUsage({ home, fetch: fetchMock, timeoutMs: 5_000, baseUrl: 'https://cli.test/v1' });
}

afterEach(async () => {
  fetchMock.mockReset();
  if (home) await rm(home, { recursive: true, force: true });
});

describe('parseGrokCliBilling', () => {
  it('maps the weekly pool and the product shares of that pool', () => {
    expect(parseGrokCliBilling(billingFixture)).toEqual({
      limits: [
        {
          label: 'Week',
          kind: 'weekly',
          percent: 20,
          severity: 'normal',
          resetsAt: PERIOD_END,
          detail: 'Grok Build 14 % · Grok Bot 6 %',
        },
      ],
    });
  });

  it('reads a missing percent as 0 % while the period is still there', () => {
    const limit = parseGrokCliBilling({
      config: { currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', end: '2026-12-16T00:00:00Z' } },
    }).limits[0];
    expect(limit).toMatchObject({ label: 'Week', percent: 0, resetsAt: new Date('2026-12-16T00:00:00Z') });
  });

  it('derives a monthly allowance from cents when the credits percent is absent', () => {
    expect(
      parseGrokCliBilling({
        config: {
          monthlyLimit: { val: '2000' },
          used: { val: 500 },
          billingPeriodEnd: '2026-12-01T00:00:00Z',
          prepaidBalance: { val: -1250 },
          onDemandCap: { val: 5000 },
          onDemandUsed: { val: 300 },
        },
      }),
    ).toEqual({
      limits: [
        {
          label: 'Month',
          kind: 'weekly',
          percent: 25,
          severity: 'normal',
          resetsAt: new Date('2026-12-01T00:00:00Z'),
          detail: 'on demand $3.00 / $50.00 · prepaid $12.50',
        },
      ],
    });
  });

  it('clamps the percent and derives severity from it', () => {
    expect(parseGrokCliBilling({ config: { creditUsagePercent: 130, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY' } } }).limits[0]).toMatchObject({
      percent: 100,
      severity: 'critical',
    });
  });

  it('returns no limits when the body has no billing config', () => {
    expect(parseGrokCliBilling({ config: null }).limits).toEqual([]);
    expect(parseGrokCliBilling({}).limits).toEqual([]);
    expect(parseGrokCliBilling('nope').limits).toEqual([]);
  });
});

describe('parseGrokCliPlan', () => {
  it('prefers the display name of the tier', () => {
    expect(parseGrokCliPlan({ subscription_tier: 'supergrok', subscription_tier_display: 'SuperGrok' })).toBe('SuperGrok');
    expect(parseGrokCliPlan({ subscription_tier: 'supergrok' })).toBe('supergrok');
    expect(parseGrokCliPlan({})).toBeNull();
  });
});

describe('collectGrokCliUsage', () => {
  it('reads the newest auth.x.ai login and the plan, and sends the access token', async () => {
    home = await mkdtemp(join(tmpdir(), 'aiu-grok-'));
    await authFile({
      'https://accounts.x.ai/sign-in': session({ key: 'old-token', expires_at: '2026-01-01T00:00:00Z' }),
      'https://auth.x.ai::client': session(),
      'https://example.test::other': session({ key: 'not-a-cli-login', expires_at: '2099-01-01T00:00:00Z' }),
    });
    await writeFile(join(home, 'version.json'), JSON.stringify({ version: '1.0.106' }));
    fetchMock.mockResolvedValueOnce(jsonResponse(billingFixture)).mockResolvedValueOnce(jsonResponse({ subscription_tier_display: 'SuperGrok' }));

    const usage = await collect();

    expect(usage).toMatchObject({
      account: { provider: 'grok', label: EMAIL, identity: EMAIL },
      status: 'ok',
      plan: 'SuperGrok',
    });
    expect(usage && usage.status === 'ok' ? usage.limits[0] : null).toMatchObject({ percent: 20, detail: 'Grok Build 14 % · Grok Bot 6 %' });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://cli.test/v1/billing?format=credits');
    expect(init?.headers).toMatchObject({
      Authorization: `Bearer ${TOKEN}`,
      'x-grok-client-version': '1.0.106',
      'x-grok-client-surface': 'grok-build',
    });
    expect(fetchMock.mock.calls[1]?.[0]).toBe('https://cli.test/v1/settings');
  });

  it('hands the caller\'s abort signal to its requests', async () => {
    home = await mkdtemp(join(tmpdir(), 'aiu-grok-'));
    await authFile({ 'https://auth.x.ai::client': session() });
    fetchMock.mockRejectedValue(new Error('aborted'));
    const controller = new AbortController();
    controller.abort();

    const usage = await collectGrokCliUsage({
      home, fetch: fetchMock, timeoutMs: 5_000, baseUrl: 'https://cli.test/v1', signal: controller.signal,
    });

    expect(fetchMock.mock.calls[0]![1]?.signal?.aborted).toBe(true);
    expect(usage).toMatchObject({ status: 'error' });
  });

  it('returns null when grok has no login', async () => {
    home = await mkdtemp(join(tmpdir(), 'aiu-grok-'));
    expect(await collect()).toBeNull();
    await authFile({ 'https://example.test::key': { key: 'nope' } });
    expect(await collect()).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports an unreadable login without the token', async () => {
    home = await mkdtemp(join(tmpdir(), 'aiu-grok-'));
    await writeFile(join(home, 'auth.json'), '{');
    const usage = await collect();
    expect(usage).toMatchObject({ status: 'error', message: 'Could not read the Grok login' });
    expect(JSON.stringify(usage)).not.toContain(TOKEN);
  });

  it('keeps the usage when the plan lookup fails', async () => {
    home = await mkdtemp(join(tmpdir(), 'aiu-grok-'));
    await authFile({ 'https://auth.x.ai::client': session() });
    fetchMock.mockResolvedValueOnce(jsonResponse(billingFixture)).mockRejectedValueOnce(new Error('settings down'));
    const usage = await collect();
    expect(usage?.status).toBe('ok');
    expect(usage && usage.status === 'ok' ? usage.plan : 'set').toBeUndefined();
  });

  it.each([401, 403])('treats HTTP %i as an expired login', async (status) => {
    home = await mkdtemp(join(tmpdir(), 'aiu-grok-'));
    await authFile({ 'https://auth.x.ai::client': session() });
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'unauthorized' }, status));
    const usage = await collect();
    expect(usage).toMatchObject({ status: 'error', message: 'Login expired', hint: 'grok login' });
    expect(JSON.stringify(usage)).not.toContain(TOKEN);
  });

  it('reports a Cloudflare challenge as blocked', async () => {
    home = await mkdtemp(join(tmpdir(), 'aiu-grok-'));
    await authFile({ 'https://auth.x.ai::client': session() });
    fetchMock.mockResolvedValueOnce(new Response('<html>', { status: 403, headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' } }));
    expect(await collect()).toMatchObject({ status: 'error', message: 'Unavailable (blocked)' });
  });

  it('reports another HTTP status, not the token', async () => {
    home = await mkdtemp(join(tmpdir(), 'aiu-grok-'));
    await authFile({ 'https://auth.x.ai::client': session() });
    fetchMock.mockResolvedValueOnce(jsonResponse({}, 502));
    const usage = await collect();
    expect(usage).toMatchObject({ status: 'error', message: 'Grok usage HTTP 502' });
    expect(JSON.stringify(usage)).not.toContain(TOKEN);
  });
});

describe('mergeGrokCliUsage', () => {
  const cli = {
    account: { provider: 'grok' as const, label: EMAIL },
    status: 'ok' as const,
    limits: [],
  };

  it('appends the CLI account and leaves an explicit login in its place', () => {
    expect(mergeGrokCliUsage([], cli)).toEqual([cli]);
    const explicit = { ...cli, limits: [{ label: 'Week', kind: 'weekly' as const, percent: 5, resetsAt: null, severity: 'normal' as const }] };
    expect(mergeGrokCliUsage([explicit], cli)).toEqual([explicit]);
  });
});
