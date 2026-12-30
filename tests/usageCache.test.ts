import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { collectUsage, type CollectDeps } from '../src/collect.ts';
import { withFileLock } from '../src/lock.ts';
import { RateLimitedError, type Account, type Provider, type UsageSnapshot } from '../src/types.ts';
import { fileUsageCache } from '../src/usageCache.ts';
import { tempDir } from './helpers/tempDir.ts';

const START = new Date('2026-12-24T10:00:00Z');
const account: Account = { provider: 'claude', label: 'personal' };
const snapshot: UsageSnapshot = {
  plan: 'max',
  limits: [{ label: '5h', percent: 10, resetsAt: new Date('2026-12-24T12:00:00Z'), severity: 'normal' }],
};

let dir: string;
let clock: Date;
let fetchUsage: ReturnType<typeof vi.fn<() => Promise<UsageSnapshot>>>;

beforeEach(async () => {
  dir = await tempDir({ config: true });
  clock = START;
  fetchUsage = vi.fn(async () => snapshot);
});

const later = (ms: number) => { clock = new Date(clock.getTime() + ms); };

function deps(overrides: Partial<CollectDeps> = {}): CollectDeps {
  const provider: Provider<unknown> = {
    id: 'claude',
    login: async () => ({ credentials: {} }),
    needsRefresh: () => false,
    refresh: async (credentials) => credentials,
    fetchUsage,
  };
  return {
    providers: { claude: provider },
    loadCredentials: async () => ({ token: 'secret-token' }),
    saveCredentials: async () => {},
    now: () => clock,
    timeoutMs: 1000,
    refreshTimeoutMs: 1000,
    lock: withFileLock,
    cache: fileUsageCache,
    ...overrides,
  };
}

const load = async (overrides: Partial<CollectDeps> = {}) => (await collectUsage([account], deps(overrides)))[0]!;
const file = () => join(dir, 'cache', 'claude__personal.json');

describe('shared usage cache', () => {
  it('answers a second load within a minute without asking again', async () => {
    await load();
    later(30_000);
    expect(await load()).toEqual({ account, status: 'ok', ...snapshot, fetchedAt: START });
    expect(fetchUsage).toHaveBeenCalledOnce();
  });

  it('says when the login ends beside shared limits too', async () => {
    const endsAt = new Date('2026-12-26T10:00:00Z');
    const { providers } = deps();
    providers.claude!.loginEndsAt = () => endsAt;
    await load({ providers });
    later(30_000);
    expect(await load({ providers })).toMatchObject({ status: 'ok', fetchedAt: START, loginEndsAt: endsAt });
    expect(fetchUsage).toHaveBeenCalledOnce();
  });

  it('asks once when several runs load at the same time', async () => {
    await Promise.all([load(), load(), load()]);
    expect(fetchUsage).toHaveBeenCalledOnce();
  });

  it('asks again once the limits are old', async () => {
    await load();
    later(56_000);
    await load();
    expect(fetchUsage).toHaveBeenCalledTimes(2);
  });

  it('lets a caller ask for younger limits', async () => {
    await load();
    later(11_000);
    await load({ maxAgeMs: 10_000 });
    expect(fetchUsage).toHaveBeenCalledTimes(2);
  });

  it('keeps the file private and free of tokens', async () => {
    await load();
    expect(await readFile(file(), 'utf8')).not.toContain('secret-token');
    expect((await stat(file())).mode & 0o777).toBe(0o600);
  });

  it('ignores a broken file', async () => {
    await load();
    await writeFile(file(), '{"snapshot":');
    later(1000);
    expect((await load()).status).toBe('ok');
    expect(fetchUsage).toHaveBeenCalledTimes(2);
  });

  it('shows the last limits as stale after HTTP 429 and waits before asking again', async () => {
    await load();
    later(60_000);
    fetchUsage.mockRejectedValue(new RateLimitedError('Claude usage HTTP 429', 300_000));
    const limited = { account, status: 'ok', ...snapshot, fetchedAt: START, stale: 'Claude usage HTTP 429' };
    expect(await load()).toEqual(limited);
    later(299_000);
    expect(await load({ maxAgeMs: 10_000 })).toEqual(limited);
    expect(fetchUsage).toHaveBeenCalledTimes(2);
    later(2000);
    fetchUsage.mockResolvedValue(snapshot);
    expect(await load()).not.toHaveProperty('stale');
    expect(fetchUsage).toHaveBeenCalledTimes(3);
  });

  it('doubles the pause while HTTP 429 repeats without Retry-After', async () => {
    fetchUsage.mockRejectedValue(new RateLimitedError('Claude usage HTTP 429'));
    await load();
    later(61_000);
    await load();
    later(61_000);
    expect(await load()).toMatchObject({ status: 'error', message: 'Claude usage HTTP 429 (next try in 59s)' });
    expect(fetchUsage).toHaveBeenCalledTimes(2);
  });

  it('does not show limits older than an hour', async () => {
    await load();
    later(3_601_000);
    fetchUsage.mockRejectedValue(new RateLimitedError('Claude usage HTTP 429'));
    expect((await load()).status).toBe('error');
  });

  it('does not remember other failures', async () => {
    fetchUsage.mockRejectedValueOnce(new Error('offline'));
    expect((await load()).status).toBe('error');
    expect((await load()).status).toBe('ok');
  });
});
