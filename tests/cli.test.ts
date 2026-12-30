import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main, type CliDeps } from '../src/cli.ts';
import { pickAccount, type PickerData } from '../src/picker.ts';
import { fakeLoginIO, type FakeLoginIO } from './helpers/login.ts';
import { endedLogin, signedInAs } from './helpers/profiles.ts';
import { tempDir } from './helpers/tempDir.ts';
import { terminal } from './helpers/terminal.ts';
import { UPDATE_TIMEOUT_MS, type ToolDeps } from '../src/tools.ts';
import { fileUsageCache } from '../src/usageCache.ts';
import { accountId, AuthExpiredError, type Account, type AccountUsage, type Provider } from '../src/types.ts';
import { fakeToolDeps, latestVersions, type FakeToolState } from './helpers/tools.ts';
import { usageBuilders } from './helpers/usage.ts';

const NOW = new Date('2026-11-18T22:00:00Z');

const { session } = usageBuilders(NOW);

let dir: string;
let accounts: Account[];
let credentials: Map<string, unknown>;
let stdout: string;
let stderr: string;
let locks: string[];
/** What `<tool> --version` prints; no tool is installed unless a test says so. */
let toolVersions: Record<string, string>;
/** The latest version the registry (or `grok update --check`) reports per tool. */
let latest: { claude?: string; codex?: string; grok?: string };
/** What `<tool> update` does: its result, and the version installed afterwards. */
let toolUpdates: FakeToolState['updates'];
let toolCommands: string[];

const toolDeps = (): ToolDeps =>
  fakeToolDeps({ dir, now: () => NOW, installed: toolVersions, ...latestVersions(latest), updates: toolUpdates, commands: toolCommands, requests: [] });

const fakeProvider: Provider<{ token: string }> = {
  id: 'claude',
  reportsIdentity: true,
  login: async () => ({ credentials: { token: 'new' }, identity: 'me@example.com' }),
  needsRefresh: () => false,
  refresh: async (stored) => stored,
  fetchUsage: async () => ({
    plan: 'max',
    limits: [{ label: '5h', percent: 42, resetsAt: null, severity: 'normal' }],
  }),
};

const ranUpdate = (tool: string) => toolCommands.some((command) => command.startsWith(`${tool} update @`));

function deps(): Partial<CliDeps> {
  return {
    providers: { claude: fakeProvider as Provider<unknown> },
    listAccounts: async () => accounts,
    upsertAccount: async (account) => {
      accounts = [...accounts.filter((existing) => accountId(existing) !== accountId(account)), account];
    },
    removeAccount: async (id) => {
      const before = accounts.length;
      accounts = accounts.filter((account) => accountId(account) !== id);
      return accounts.length !== before;
    },
    loadCredentials: async (id) => credentials.get(id) ?? null,
    saveCredentials: async (id, value) => void credentials.set(id, value),
    deleteCredentials: async (id) => void credentials.delete(id),
    io: fakeLoginIO(),
    out: (text) => (stdout += `${text}\n`),
    err: (text) => (stderr += `${text}\n`),
    now: () => NOW,
    color: 'none',
    columns: undefined,
    interactive: false,
    lock: async (name, fn) => {
      locks.push(name);
      return fn();
    },
    tools: toolDeps(),
    profiles: { status: async () => null, login: async () => { throw new Error('Unexpected login'); } },
    grokHomes: async () => [dir],
    grokCli: async () => null,
  };
}

beforeEach(async () => {
  dir = await tempDir({ config: true });
  accounts = [];
  credentials = new Map();
  stdout = '';
  stderr = '';
  locks = [];
  toolVersions = {};
  latest = {};
  toolUpdates = {};
  toolCommands = [];
});

describe('aiu', () => {
  it('prints a hint when no accounts are configured', async () => {
    expect(await main([], deps())).toBe(0);
    expect(stdout).toContain('No accounts yet. Add one with: aiu login <claude|chatgpt|grok> [--name <label>]');
  });

  it('prints the usage table by default', async () => {
    accounts = [{ provider: 'claude', label: 'personal' }];
    credentials.set('claude/personal', { token: 't' });
    expect(await main([], deps())).toBe(0);
    expect(stdout).toContain('personal');
    expect(stdout).toContain(' 42 %');
  });

  it('prints which account to use now above the accounts in burn order', async () => {
    accounts = [{ provider: 'claude', label: 'personal' }];
    credentials.set('claude/personal', { token: 't' });
    const weeklyProvider: Provider<unknown> = {
      ...(fakeProvider as Provider<unknown>),
      fetchUsage: async () => ({
        limits: [{ label: 'Week (all)', kind: 'weekly', percent: 40, resetsAt: new Date(NOW.getTime() + 10 * 3_600_000), severity: 'normal' }],
      }),
    };
    expect(await main([], { ...deps(), providers: { claude: weeklyProvider } })).toBe(0);
    expect(stdout.indexOf('Accounts')).toBeGreaterThan(stdout.indexOf('Use now'));
    expect(stdout).toMatch(/★ Claude +Switch to +personal.*60 % lapses in 10h 0m/);
  });

  it('prints valid JSON with --json when no accounts are configured', async () => {
    expect(await main(['--json'], deps())).toBe(0);
    expect(JSON.parse(stdout)).toEqual({
      generatedAt: NOW.toISOString(),
      accounts: [],
      recommendation: { providers: [], models: [], plan: [] },
      tools: [],
    });
  });

  describe('with the shared usage cache', () => {
    const cached = () => ({ ...deps(), usageCache: fileUsageCache });
    const stored = async () => (await fileUsageCache.read('claude/personal')).last;

    beforeEach(() => {
      accounts = [{ provider: 'claude', label: 'personal' }];
      credentials.set('claude/personal', { token: 't' });
    });

    it('asks the provider once for two runs', async () => {
      const fetchUsage = vi.fn(fakeProvider.fetchUsage);
      const shared = { ...cached(), providers: { claude: { ...(fakeProvider as Provider<unknown>), fetchUsage } } };
      await main(['--print'], shared);
      await main(['--print'], shared);
      expect(fetchUsage).toHaveBeenCalledOnce();
    });

    it('says on stderr that limits are old', async () => {
      await fileUsageCache.write('claude/personal', {
        last: { snapshot: { limits: [] }, fetchedAt: new Date(NOW.getTime() - 180_000) },
        blocked: { until: new Date(NOW.getTime() + 60_000), strikes: 1, message: 'Claude usage HTTP 429' },
      });
      await main(['--print'], cached());
      expect(stderr).toContain('claude/personal: Claude usage HTTP 429. Showing limits from 3m 0s ago.');
    });

    /** An account known by the fake provider's identity whose limits are 3 minutes old and rate limited. */
    const rateLimitedAccount = async (percent = 10) => {
      const { identity } = await fakeProvider.login(fakeLoginIO());
      accounts = [{ provider: 'claude', label: 'personal', identity }];
      await fileUsageCache.write('claude/personal', {
        last: {
          snapshot: { limits: [{ label: 'Week', kind: 'weekly', percent, resetsAt: new Date(NOW.getTime() + 3_600_000), severity: 'normal' }] },
          fetchedAt: new Date(NOW.getTime() - 180_000),
        },
        blocked: { until: new Date(NOW.getTime() + 60_000), strikes: 1, message: 'Claude usage HTTP 429' },
      });
      return identity!;
    };

    it.each([
      ['a direct switch', ['switch', 'claude/personal']],
      ['--auto', ['switch', '--auto']],
    ])('says that limits are old on %s', async (_name, argv) => {
      const identity = await rateLimitedAccount();
      const profiles = { status: async () => signedInAs(identity), login: async () => undefined };
      await main(argv, { ...cached(), profiles });
      expect(stderr).toContain('claude/personal: Claude usage HTTP 429. Showing limits from 3m 0s ago.');
    });

    it('says that limits are old when --auto skips a service because of them', async () => {
      await rateLimitedAccount(100);
      await main(['switch', '--auto'], cached());
      expect(stdout).toContain('claude: skipped (limits exhausted)');
      expect(stderr).toContain('claude/personal: Claude usage HTTP 429. Showing limits from 3m 0s ago.');
    });

    it('no longer reports a failed refresh after the only old row is reauthorized', async () => {
      await rateLimitedAccount();
      const seen: Pick<PickerData, 'failed' | 'failure'>[] = [];
      const pick: typeof pickAccount = async ({ failed, failure }) => {
        seen.push({ failed, failure });
        return seen.length === 1 ? { action: 'reauthorize', id: 'claude/personal' } : null;
      };
      expect(await main([], { ...cached(), interactive: true, pick })).toBe(0);
      expect(seen).toEqual([
        { failed: true, failure: 'Could not refresh claude/personal: Claude usage HTTP 429' },
        { failed: false, failure: undefined },
      ]);
    });

    it.each([
      ['login', ['login', 'claude', '--name', 'personal']],
      ['remove', ['remove', 'claude/personal']],
    ])('forgets the limits of an account on %s', async (_name, argv) => {
      await main(['--print'], cached());
      expect(await stored()).toBeDefined();
      expect(await main(argv, cached())).toBe(0);
      expect(await stored()).toBeUndefined();
    });
  });

  it('prints JSON with --json', async () => {
    accounts = [{ provider: 'claude', label: 'personal' }];
    credentials.set('claude/personal', { token: 't' });
    expect(await main(['--json'], deps())).toBe(0);
    expect(JSON.parse(stdout).accounts[0]).toMatchObject({ id: 'claude/personal', status: 'ok' });
  });

  it('exits 0 even when an account fails', async () => {
    accounts = [{ provider: 'claude', label: 'personal' }];
    expect(await main([], deps())).toBe(0);
    expect(stdout).toContain('No credentials stored');
  });
});

describe('aiu: Grok CLI usage', () => {
  const grokUsage = async (): Promise<AccountUsage> => ({
    account: { provider: 'grok', label: 'me@example.com', identity: 'me@example.com' },
    status: 'ok',
    plan: 'SuperGrok',
    limits: [
      {
        label: 'Week',
        kind: 'weekly',
        percent: 20,
        resetsAt: new Date('2026-12-16T13:46:48.882Z'),
        severity: 'normal',
        detail: 'Grok Build 14 % · Grok Bot 6 %',
      },
    ],
  });

  it('shows the signed-in grok CLI when no account was added with aiu login', async () => {
    expect(await main([], { ...deps(), grokCli: grokUsage })).toBe(0);
    expect(stdout).not.toContain('No accounts yet');
    expect(stdout).toMatch(/★ Grok +Keep using +me@example\.com/);
    expect(stdout).toContain(' 20 %');
    expect(stdout).toContain('Grok Build 14 % · Grok Bot 6 %');
  });

  it('includes that account in --json', async () => {
    expect(await main(['--json'], { ...deps(), grokCli: grokUsage })).toBe(0);
    expect(JSON.parse(stdout).accounts[0]).toMatchObject({
      id: 'grok/me@example.com',
      provider: 'grok',
      active: true,
      plan: 'SuperGrok',
      status: 'ok',
    });
  });

  it('keeps an explicit grok login instead of the CLI session with the same label', async () => {
    accounts = [{ provider: 'grok', label: 'me@example.com' }];
    credentials.set('grok/me@example.com', { cookie: 'sso=abc', userAgent: 'test' });
    const grok: Provider<unknown> = {
      id: 'grok',
      login: async () => ({ credentials: {} }),
      needsRefresh: () => false,
      refresh: async (stored) => stored,
      fetchUsage: async () => ({
        limits: [{ label: 'Week', kind: 'weekly', percent: 5, resetsAt: null, severity: 'normal' }],
      }),
    };
    expect(await main([], { ...deps(), providers: { grok }, grokCli: grokUsage })).toBe(0);
    expect(stdout).toContain('  5 %');
    expect(stdout).not.toContain(' 20 %');
  });
});

describe('aiu: Tools section', () => {
  beforeEach(() => {
    toolVersions = { claude: '2.1.330 (Claude Code)', grok: 'grok 1.0.89' };
    latest = { claude: '2.1.341', grok: '1.0.89' };
    accounts = [{ provider: 'claude', label: 'personal' }];
    credentials.set('claude/personal', { token: 't' });
  });

  it('ends the default output with the installed tools', async () => {
    expect(await main([], deps())).toBe(0);
    expect(stdout.trimEnd().split('\n').slice(-5)).toEqual([
      '',
      expect.stringMatching(/^╭─ Tools .*aiu update.*╮$/),
      expect.stringMatching(/^│ +claude +2\.1\.330 +→ 2\.1\.341 +│$/),
      expect.stringMatching(/^│ +grok +1\.0\.89 +✓ latest +│$/),
      expect.stringMatching(/^╰─+╯$/),
    ]);
  });

  it('leaves the section out when no tool is installed', async () => {
    toolVersions = {};
    expect(await main([], deps())).toBe(0);
    expect(stdout).not.toContain('Tools');
  });

  it('adds the tools to --json', async () => {
    expect(await main(['--json'], deps())).toBe(0);
    expect(JSON.parse(stdout).tools).toEqual([
      { id: 'claude', installed: '2.1.330', latest: '2.1.341', updateAvailable: true },
      { id: 'grok', installed: '1.0.89', latest: '1.0.89', updateAvailable: false },
    ]);
  });

  it('shows the tools even when no account is configured', async () => {
    accounts = [];
    expect(await main([], { ...deps(), columns: 48 })).toBe(0);
    expect(stdout).toContain('No accounts yet.');
    expect(stdout).toContain('╭─ Tools');
    expect(stdout).toMatch(/│ +claude +2\.1\.330 +→ 2\.1\.341/);
    expect(stdout.slice(stdout.indexOf('╭─ Tools')).split('\n').every((line) => line.length <= 48)).toBe(true);
    stdout = '';
    expect(await main(['--json'], deps())).toBe(0);
    expect(JSON.parse(stdout).tools).toHaveLength(2);
  });

  it('still prints the usage when the version checks blow up', async () => {
    const broken: ToolDeps = {
      ...toolDeps(),
      run: async () => Promise.reject(new Error('spawn failed')),
      cacheDir: () => {
        throw new Error('no home');
      },
    };
    expect(await main([], { ...deps(), tools: broken })).toBe(0);
    expect(stdout).toContain('personal');
    expect(stdout).not.toContain('Tools');
  });

  it('works without a usable cache directory', async () => {
    const uncached: ToolDeps = {
      ...toolDeps(),
      cacheDir: () => {
        throw new Error('no home');
      },
    };
    expect(await main([], { ...deps(), tools: uncached })).toBe(0);
    expect(stdout).toMatch(/│ +claude +2\.1\.330 +→ 2\.1\.341/);
  });
});

describe('aiu update', () => {
  beforeEach(() => {
    toolVersions = { claude: '2.1.330 (Claude Code)', codex: 'codex-cli 0.171.0' };
    latest = { claude: '2.1.341', codex: '0.171.0', grok: '1.0.92' };
    toolUpdates = { claude: { installs: '2.1.341 (Claude Code)' } };
  });

  it('updates every installed tool and skips the ones that are not installed', async () => {
    expect(await main(['update'], deps())).toBe(0);
    expect(stdout).toBe(
      ['  claude   2.1.330 → 2.1.341   ✓ updated', '  codex    0.171.0             ✓ already latest', ''].join('\n'),
    );
    expect(toolCommands).toContain(`claude update @${UPDATE_TIMEOUT_MS}`);
    expect(ranUpdate('codex')).toBe(false);
  });

  it('updates only the named tools, accepting chatgpt for codex', async () => {
    expect(await main(['update', 'chatgpt', 'codex'], deps())).toBe(0);
    expect(stdout).toBe('  codex    0.171.0             ✓ already latest\n');
    expect(ranUpdate('claude')).toBe(false);
  });

  it('reports a failure, carries on with the other tools and exits 1', async () => {
    toolUpdates = { claude: { result: { code: 1, output: 'network unreachable' } } };
    expect(await main(['update', 'claude', 'codex'], deps())).toBe(1);
    expect(stdout).toContain('  claude   2.1.330             ! failed: network unreachable');
    expect(stdout).toContain('  codex    0.171.0             ✓ already latest');
  });

  it('reports a named tool that is not installed and exits 1', async () => {
    expect(await main(['update', 'grok'], deps())).toBe(1);
    expect(stdout).toBe('  grok                         ! not installed\n');
  });

  it('rejects an unknown tool before running anything', async () => {
    expect(await main(['update', 'claude', 'gemini'], deps())).toBe(2);
    expect(stderr).toContain('Unknown tool: gemini. Use one of: claude, codex, grok');
    expect(toolCommands).toEqual([]);
  });

  it('says so when no tool is installed', async () => {
    toolVersions = {};
    expect(await main(['update'], deps())).toBe(0);
    expect(stdout).toBe('No tools installed.\n');
  });

  it('keeps rejecting extra arguments of other commands', async () => {
    expect(await main(['remove', 'claude/a', 'claude/b'], deps())).toBe(2);
    expect(stderr).toContain('Unexpected argument: claude/b');
  });
});

describe('aiu login', () => {
  it('stores credentials and the account with its identity', async () => {
    expect(await main(['login', 'claude', '--name', 'personal'], deps())).toBe(0);
    expect(credentials.get('claude/personal')).toEqual({ token: 'new' });
    expect(accounts).toEqual([{ provider: 'claude', label: 'personal', identity: 'me@example.com' }]);
    expect(stdout).toContain('Added claude/personal (me@example.com)');
    expect(locks).toEqual(['claude__personal']);
  });

  it('accepts an e-mail address as label', async () => {
    expect(await main(['login', 'claude', '--name', 'me+ai@example.com'], deps())).toBe(0);
    expect(credentials.has('claude/me+ai@example.com')).toBe(true);
  });

  it('accepts a label of exactly 64 characters', async () => {
    expect(await main(['login', 'claude', '--name', 'a'.repeat(64)], deps())).toBe(0);
  });

  it('removes the new secret when saving the account entry fails', async () => {
    const failingUpsert = async () => {
      throw new Error('disk full');
    };
    expect(await main(['login', 'claude', '--name', 'personal'], { ...deps(), upsertAccount: failingUpsert })).toBe(1);
    expect(credentials.has('claude/personal')).toBe(false);
    expect(stderr).toContain('disk full');
  });

  it('keeps the existing secret of a re-login when saving the account entry fails', async () => {
    accounts = [{ provider: 'claude', label: 'personal' }];
    const failingUpsert = async () => {
      throw new Error('disk full');
    };
    expect(await main(['login', 'claude', '--name', 'personal'], { ...deps(), upsertAccount: failingUpsert })).toBe(1);
    expect(credentials.get('claude/personal')).toEqual({ token: 'new' });
  });

  it('adds a second account with the same e-mail under the label --name gives', async () => {
    accounts = [{ provider: 'claude', label: 'personal', identity: 'me@example.com' }];
    credentials.set('claude/personal', { token: 'old' });
    expect(await main(['login', 'claude', '--name', 'team'], deps())).toBe(0);
    expect(credentials.get('claude/personal')).toEqual({ token: 'old' });
    expect(credentials.get('claude/team')).toEqual({ token: 'new' });
    expect(accounts.map(accountId)).toEqual(['claude/personal', 'claude/team']);
    expect(stdout).toContain('Added claude/team (me@example.com)');
  });

  it.each([['Bad Name'], ['_x'], ['a'.repeat(65)], ['a"b'], ['a/b']])('rejects the label %s', async (label) => {
    expect(await main(['login', 'claude', '--name', label], deps())).toBe(2);
    expect(stderr).toContain('Invalid label');
  });

  it('rejects an empty label and an unknown provider', async () => {
    expect(await main(['login', 'claude', '--name', ''], deps())).toBe(2);
    expect(stderr).toContain('Invalid label');
    expect(await main(['login', 'gemini', '--name', 'x'], deps())).toBe(2);
    expect(stderr).toContain('Unknown provider: gemini');
  });

  describe('without --name', () => {
    const withIdentity = (identity: string | undefined): Partial<CliDeps> => ({
      ...deps(),
      providers: {
        claude: {
          ...fakeProvider,
          login: async () => ({ credentials: { token: 'new' }, ...(identity ? { identity } : {}) }),
        } as Provider<unknown>,
      },
    });

    it('labels the account with its login e-mail', async () => {
      expect(await main(['login', 'claude'], deps())).toBe(0);
      expect(credentials.get('claude/me@example.com')).toEqual({ token: 'new' });
      expect(accounts).toEqual([{ provider: 'claude', label: 'me@example.com', identity: 'me@example.com' }]);
      expect(stdout).toContain('Added claude/me@example.com (me@example.com)');
      expect(locks).toEqual(['claude__me@example.com']);
    });

    it('lowercases the e-mail, since labels are lowercase', async () => {
      expect(await main(['login', 'claude'], withIdentity('Me@Example.com'))).toBe(0);
      expect(accounts).toEqual([{ provider: 'claude', label: 'me@example.com', identity: 'Me@Example.com' }]);
    });

    it('logs in again to the known account with the same e-mail instead of adding a duplicate', async () => {
      accounts = [
        { provider: 'chatgpt', label: 'pro', identity: 'me@example.com' },
        { provider: 'claude', label: 'personal', identity: 'Me@example.com' },
      ];
      expect(await main(['login', 'claude'], deps())).toBe(0);
      expect(credentials.get('claude/personal')).toEqual({ token: 'new' });
      expect(accounts.map(accountId)).toEqual(['chatgpt/pro', 'claude/personal']);
      expect(stdout).toContain('Logged in again to claude/personal (me@example.com)');
      expect(stdout).not.toContain('Added');
    });

    describe('to an e-mail that is already stored', () => {
      /** Signs in as me@example.com to a service that can tell subscriptions apart. */
      const chatgpt = (sameSubscription: boolean): Partial<CliDeps> => ({
        ...deps(),
        providers: { chatgpt: { ...fakeProvider, id: 'chatgpt', sameSubscription: () => sameSubscription } as Provider<unknown> },
      });
      const pro: Account = { provider: 'chatgpt', label: 'pro', identity: 'me@example.com' };

      beforeEach(() => {
        accounts = [pro];
        credentials.set('chatgpt/pro', { token: 'old' });
      });

      it('renews the same subscription', async () => {
        expect(await main(['login', 'chatgpt'], chatgpt(true))).toBe(0);
        expect(credentials.get('chatgpt/pro')).toEqual({ token: 'new' });
        expect(stdout).toContain('Logged in again to chatgpt/pro (me@example.com)');
      });

      it('asks for --name instead of replacing a different subscription', async () => {
        expect(await main(['login', 'chatgpt'], chatgpt(false))).toBe(2);
        expect(stderr).toBe('You signed in as me@example.com, but chatgpt/pro is a different subscription with the same e-mail; pass --name <label>.\n');
        expect([...credentials]).toEqual([['chatgpt/pro', { token: 'old' }]]);
        expect(accounts).toEqual([pro]);
      });

      it('keeps a stored login it cannot compare the new one with', async () => {
        const loadCredentials = async () => { throw new Error('Stored login for chatgpt/pro is corrupted'); };
        expect(await main(['login', 'chatgpt'], { ...chatgpt(true), loadCredentials })).toBe(1);
        expect(stderr).toContain('Stored login for chatgpt/pro is corrupted');
        expect([...credentials]).toEqual([['chatgpt/pro', { token: 'old' }]]);
      });

      it('replaces it when --name says so', async () => {
        expect(await main(['login', 'chatgpt', '--name', 'pro'], chatgpt(false))).toBe(0);
        expect(credentials.get('chatgpt/pro')).toEqual({ token: 'new' });
      });
    });

    it('asks for --name when the e-mail is the label of an account with another e-mail', async () => {
      const other: Account = { provider: 'claude', label: 'me@example.com', identity: 'other@example.com' };
      accounts = [other];
      credentials.set('claude/me@example.com', { token: 'old' });
      expect(await main(['login', 'claude'], deps())).toBe(2);
      expect(stderr).toBe('You signed in as me@example.com, but claude/me@example.com already exists for other@example.com; pass --name <label>.\n');
      expect([...credentials]).toEqual([['claude/me@example.com', { token: 'old' }]]);
      expect(accounts).toEqual([other]);
    });

    it('asks for --name when several known accounts use the e-mail', async () => {
      accounts = [
        { provider: 'claude', label: 'personal', identity: 'me@example.com' },
        { provider: 'claude', label: 'team', identity: 'me@example.com' },
      ];
      expect(await main(['login', 'claude'], deps())).toBe(2);
      expect(stderr).toContain('Several claude accounts use me@example.com (personal, team); pass --name <label>');
      expect(credentials.size).toBe(0);
    });

    it('asks for --name when another account has the e-mail only as its label', async () => {
      accounts = [
        { provider: 'claude', label: 'work', identity: 'me@example.com' },
        { provider: 'claude', label: 'me@example.com' },
      ];
      expect(await main(['login', 'claude'], deps())).toBe(2);
      expect(stderr).toBe('Several claude accounts use me@example.com (work, me@example.com); pass --name <label>.\n');
      expect(credentials.size).toBe(0);
    });

    it('asks for --name when the login reports no e-mail', async () => {
      expect(await main(['login', 'claude'], withIdentity(undefined))).toBe(2);
      expect(stderr).toContain('claude did not report the account e-mail; pass --name <label>');
      expect(credentials.size).toBe(0);
      expect(accounts).toEqual([]);
    });

    it('asks for --name when the e-mail is not a valid label', async () => {
      expect(await main(['login', 'claude'], withIdentity(`${'a'.repeat(60)}@example.com`))).toBe(2);
      expect(stderr).toContain('cannot be used as a label; pass --name <label>');
      expect(credentials.size).toBe(0);
    });

    it('asks for --name before logging in to a provider that reports no e-mail', async () => {
      let loggedIn = false;
      const grok = {
        ...fakeProvider,
        id: 'grok',
        reportsIdentity: undefined,
        login: async () => {
          loggedIn = true;
          return { credentials: { token: 'new' } };
        },
      } as Provider<unknown>;
      expect(await main(['login', 'grok'], { ...deps(), providers: { grok } })).toBe(2);
      expect(stderr).toContain('grok does not report the account e-mail; pass --name <label>');
      expect(loggedIn).toBe(false);
    });
  });

  it('rejects a provider that is not implemented and lists only implemented ones', async () => {
    expect(await main(['login', 'grok', '--name', 'main'], deps())).toBe(2);
    expect(stderr).toContain('Unknown provider: grok. Use one of: claude\n');
  });
});

describe('aiu accounts / remove', () => {
  it('lists accounts with identity', async () => {
    accounts = [{ provider: 'claude', label: 'personal', identity: 'me@example.com' }];
    expect(await main(['accounts'], deps())).toBe(0);
    expect(stdout).toContain('claude/personal  me@example.com');
  });

  it('removes an account and its credentials', async () => {
    accounts = [{ provider: 'claude', label: 'personal' }];
    credentials.set('claude/personal', { token: 't' });
    expect(await main(['remove', 'claude/personal'], deps())).toBe(0);
    expect(accounts).toEqual([]);
    expect(credentials.has('claude/personal')).toBe(false);
    expect(locks).toEqual(['claude__personal']);
  });

  it('rejects extra arguments instead of acting on the first ones', async () => {
    accounts = [{ provider: 'claude', label: 'personal' }];
    expect(await main(['remove', 'claude/personal', 'typo'], deps())).toBe(2);
    expect(stderr).toContain('Unexpected argument: typo');
    expect(accounts).toHaveLength(1);
  });

  it('keeps the account listed when the Keychain refuses to delete its credentials', async () => {
    accounts = [{ provider: 'claude', label: 'personal' }];
    const failingDelete = async () => {
      throw new Error('Keychain delete failed');
    };
    expect(await main(['remove', 'claude/personal'], { ...deps(), deleteCredentials: failingDelete })).toBe(1);
    expect(accounts).toEqual([{ provider: 'claude', label: 'personal' }]);
    expect(stderr).toContain('Keychain delete failed');
  });

  it('fails for an unknown account', async () => {
    expect(await main(['remove', 'claude/nobody'], deps())).toBe(1);
    expect(stderr).toContain('No such account: claude/nobody');
  });

  it('reports an id that cannot exist as unknown, without touching the Keychain', async () => {
    let deleted = false;
    const trackingDelete = async () => {
      deleted = true;
    };
    expect(await main(['remove', 'claude/my label'], { ...deps(), deleteCredentials: trackingDelete })).toBe(1);
    expect(stderr).toContain('No such account: claude/my label');
    expect(deleted).toBe(false);
  });
});

describe('help and unknown input', () => {
  it.each(['-h', '--help'])('explains the picker, shell integration and scripted output with %s', async (flag) => {
    const pick = vi.fn<CliDeps['pick']>();
    expect(await main([flag], { ...deps(), interactive: true, pick })).toBe(0);
    expect(stdout).toContain('Usage:');
    expect(stdout).toContain('aiu -p, aiu --print');
    expect(stdout).toContain('aiu --json');
    expect(stdout).toContain('eval "$(aiu shell)"');
    expect(stdout).toContain('pnpm run setup:shell');
    expect(stdout).toMatch(/Enter +Switch profiles/);
    expect(stdout).toMatch(/R +Renew .* without switching/);
    expect(stdout).toMatch(/A +Add an account/);
    expect(stdout).toMatch(/Space +Load the limits again now/);
    expect(stdout).toContain('loads the limits again every minute');
    expect(stdout).toContain('aiu switch [provider] --auto');
    expect(pick).not.toHaveBeenCalled();
    expect(toolCommands).toEqual([]);
  });

  it('exits 2 for an unknown command or option', async () => {
    expect(await main(['frobnicate'], deps())).toBe(2);
    expect(await main(['--bogus'], deps())).toBe(2);
    expect(stderr).toContain('Usage:');
  });
});

describe('aiu switch', () => {
  let apply: ReturnType<typeof vi.fn<CliDeps['apply']>>;
  let pick: ReturnType<typeof vi.fn<CliDeps['pick']>>;
  let options: Partial<CliDeps>;

  beforeEach(async () => {
    vi.stubEnv('HOME', dir);
    vi.stubEnv('CLAUDE_CONFIG_DIR', undefined);
    vi.stubEnv('CODEX_HOME', undefined);
    vi.stubEnv('AIU_BASE_CLAUDE_CONFIG_DIR', undefined);
    vi.stubEnv('AIU_BASE_CODEX_HOME', undefined);
    accounts = [
      { provider: 'claude', label: 'main', identity: 'me@example.com' },
      { provider: 'claude', label: 'other', identity: 'other@example.com' },
      { provider: 'chatgpt', label: 'pro', identity: 'pro@example.com' },
    ];
    for (const account of accounts) credentials.set(accountId(account), { token: account.label });
    const provider: Provider<unknown> = {
      ...fakeProvider,
      fetchUsage: async (value) => ({ limits: [session((value as { token: string }).token === 'main' ? 100 : 15, 2)] }),
    } as Provider<unknown>;
    const other = join(dir, 'profiles', 'claude', 'other');
    const pro = join(dir, 'profiles', 'chatgpt', 'pro');
    await Promise.all([other, pro].map((path) => mkdir(path, { recursive: true })));
    apply = vi.fn<CliDeps['apply']>(() => true);
    pick = vi.fn<CliDeps['pick']>(async () => null);
    options = {
      ...deps(),
      interactive: true,
      providers: { claude: provider, chatgpt: { ...provider, id: 'chatgpt' } },
      profiles: {
        status: async (service, home) => {
          if (service === 'claude') return signedInAs(home === other ? 'other@example.com' : 'me@example.com');
          return signedInAs(home === pro ? 'pro@example.com' : null);
        },
        login: vi.fn(async () => { throw new Error('Unexpected login'); }),
      },
      pick,
      apply,
    };
  });

  afterEach(() => { vi.unstubAllEnvs(); });

  /** Only the current Claude profile stays signed in, so claude/other needs the CLI's own login too. */
  const signOutOther = () => {
    options.profiles!.status = async (service, home) => signedInAs(service === 'claude' && home === undefined ? 'me@example.com' : null);
  };

  it.each([undefined, 'switch'])('passes active identities and only applies the selected profile (args: %s)', async (command) => {
    pick.mockResolvedValueOnce({ action: 'switch', id: 'claude/other' });
    toolVersions.claude = '2.1.330 (Claude Code)';
    expect(await main(command ? [command] : [], options)).toBe(0);
    expect(pick).toHaveBeenCalledWith(expect.objectContaining({ activeIds: new Set(['claude/main']) }), NOW, 'none', expect.objectContaining({
      tools: [expect.objectContaining({ id: 'claude', installed: '2.1.330' })],
    }));
    expect(apply).toHaveBeenCalledExactlyOnceWith('claude', join(dir, 'profiles', 'claude', 'other'), expect.any(Function));
    expect(stdout).toContain('claude/main → claude/other');
    expect(stdout).toContain('5h 85% left');
    expect(stdout).toContain('new CLI session');
    expect(toolCommands.filter((command) => command.includes('--version'))).toHaveLength(3);
  });

  it('knows when the active CLI login ends, also after a refresh that does not ask the CLI again', async () => {
    const endsAt = new Date(NOW.getTime() + 3 * 86_400_000);
    const status = vi.fn(async (service: string) => (service === 'claude' ? signedInAs('me@example.com', endsAt) : null));
    options.profiles!.status = status;
    const seen: unknown[] = [];
    pick.mockImplementationOnce(async (data, _now, _color, context) => {
      seen.push(data.cliLoginEnds, (await context!.live!.load(new AbortController().signal, false)).cliLoginEnds);
      return null;
    });
    expect(await main([], options)).toBe(0);
    expect(seen).toEqual(Array(2).fill(new Map([['claude/main', endsAt]])));
    expect(status.mock.calls.filter(([service]) => service === 'claude')).toHaveLength(1);
    expect(await main(['--print'], options)).toBe(0);
    expect(stdout).toContain('CLI login ends within 3d 0h');
    stdout = '';
    expect(await main(['--json'], options)).toBe(0);
    expect(JSON.parse(stdout).accounts[0]).toMatchObject({ id: 'claude/main', cliLoginEndsAt: endsAt.toISOString() });
  });

  it.each(['--print', '-p'])('prints a static overview with %s even in a terminal', async (flag) => {
    expect(await main([flag], { ...options, columns: 52 })).toBe(0);
    expect(stdout).toMatch(/╭─ Use now.*╭─ Accounts.*Claude.*ChatGPT/s);
    expect(stdout.split('\n').every((line) => line.length <= 52)).toBe(true);
    expect(stdout).not.toContain('❯');
    expect(pick).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });

  it('stays non-interactive when piped', async () => {
    expect(await main([], { ...options, interactive: false })).toBe(0);
    expect(stdout).toContain('Accounts');
    expect(pick).not.toHaveBeenCalled();
  });

  it('reauthorizes only the selected account and resumes on it with fresh limits', async () => {
    const id = 'claude/main';
    pick.mockResolvedValueOnce({ action: 'reauthorize', id });
    const provider = options.providers!.claude!;
    const login = vi.fn<typeof provider.login>(async () => ({ identity: 'Me@Example.com', credentials: { token: 'new' } }));
    provider.login = login;
    const save = vi.spyOn(options, 'saveCredentials');
    const upsert = vi.spyOn(options, 'upsertAccount');
    expect(await main([], options)).toBe(0);
    expect(login).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ loginHint: 'me@example.com' }));
    expect(save).toHaveBeenCalledExactlyOnceWith(id, { token: 'new' });
    expect(upsert).not.toHaveBeenCalled();
    expect(locks.filter((name) => name === 'claude__main')).toHaveLength(2);
    expect(locks.filter((name) => name === 'claude__other')).toHaveLength(1);
    expect(pick.mock.calls[0]![0].usages[0]).toMatchObject({ limits: [{ percent: 100 }] });
    const [{ usages: rows, activeIds: active }, , , context] = pick.mock.calls[1]!;
    expect(rows[0]).toMatchObject({ account: accounts[0], status: 'ok', limits: [{ percent: 15 }] });
    expect(active).toEqual(new Set([id]));
    expect(context).toMatchObject({ selectedId: id, notice: expect.stringContaining('Limits updated') });
    expect(apply).not.toHaveBeenCalled();
    expect(options.profiles!.login).not.toHaveBeenCalled();
  });

  it('switches to a signed-in Claude profile without renewing the expired usage login', async () => {
    credentials.delete('claude/other');
    const login = vi.spyOn(options.providers!.claude!, 'login');
    pick.mockResolvedValueOnce({ action: 'switch', id: 'claude/other' });
    expect(await main([], options)).toBe(0);
    expect(await main(['switch', 'claude/other'], { ...options, interactive: false })).toBe(0);
    expect(apply.mock.calls.map(([, home]) => home)).toEqual(Array(2).fill(join(dir, 'profiles', 'claude', 'other')));
    expect(stdout).toContain('claude/main → claude/other');
    expect(stderr).toContain('claude/other: no limits until you renew its usage login with R in the picker.');
    expect(login).not.toHaveBeenCalled();
    expect(credentials.has('claude/other')).toBe(false);
  });

  it('only renews the usage login on R, even when the Claude profile could be switched to', async () => {
    const id = 'claude/other';
    credentials.delete(id);
    options.providers!.claude!.login = async () => ({ identity: 'other@example.com', credentials: { token: 'new' } });
    pick.mockResolvedValueOnce({ action: 'reauthorize', id });
    expect(await main([], options)).toBe(0);
    expect(credentials.get(id)).toEqual({ token: 'new' });
    expect(pick.mock.calls[1]![3]!.notice).toContain('Reauthorized claude/other');
    expect(apply).not.toHaveBeenCalled();
  });

  it.each([['valid', true], ['expired', false]])('hands an ended login of ~/.claude to the user with a %s usage login', async (_name, valid) => {
    if (!valid) credentials.delete('claude/main');
    const login = vi.spyOn(options.providers!.claude!, 'login');
    options.profiles!.status = async (service, home) => (service === 'claude' && home === undefined ? endedLogin('me@example.com') : null);
    pick.mockResolvedValueOnce({ action: 'switch', id: 'claude/main' });
    expect(await main([], options)).toBe(0);
    expect(pick).toHaveBeenCalledOnce();
    expect(stdout).toContain('The CLI login of claude/main has ended. Run this command to sign in again:\n  claude auth login --email \'me@example.com\'\n');
    expect(await main(['switch', 'claude/main'], options)).toBe(1);
    expect(stderr).toContain('claude/main: The CLI login has ended. Sign in again with: claude auth login --email \'me@example.com\'');
    expect(login).not.toHaveBeenCalled();
    expect(options.profiles!.login).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });

  it('renews the usage login first when the Claude profile is signed out too', async () => {
    const id = 'claude/other';
    signOutOther();
    options.profiles!.login = vi.fn(async () => {
      options.profiles!.status = async (_, home) => signedInAs(home ? 'other@example.com' : 'me@example.com');
    });
    const provider = options.providers!.claude!;
    provider.needsRefresh = (value) => (value as { token: string }).token === 'other';
    provider.refresh = async () => { throw new AuthExpiredError(); };
    provider.login = async () => ({ identity: 'other@example.com', credentials: { token: 'new' } });
    pick.mockResolvedValueOnce({ action: 'switch', id });
    expect(await main([], options)).toBe(0);
    expect(pick.mock.calls[0]![0].usages[1]).toMatchObject({ status: 'error', loginRequired: true });
    expect(credentials.get(id)).toEqual({ token: 'new' });
    expect(options.profiles!.login).toHaveBeenCalledOnce();
    expect(apply).toHaveBeenCalledExactlyOnceWith('claude', join(dir, 'profiles', 'claude', 'other'), expect.any(Function));
    expect(stdout).toContain('5h 85% left');
  });

  it.each(['saving credentials', 'releasing the lock'])('cancels the switch after Ctrl+C while %s', async (when) => {
    const id = 'claude/other';
    signOutOther();
    credentials.delete(id);
    options.providers!.claude!.login = async () => ({ identity: 'other@example.com', credentials: { token: 'new' } });
    options.saveCredentials = async (account, value) => {
      if (when === 'saving credentials') process.emit('SIGINT', 'SIGINT');
      credentials.set(account, value);
    };
    options.lock = async (name, fn) => {
      const result = await fn();
      if (when === 'releasing the lock' && name === 'claude__other' && credentials.has(id)) process.emit('SIGINT', 'SIGINT');
      return result;
    };
    pick.mockResolvedValueOnce({ action: 'switch', id });
    expect(await main([], options)).toBe(0);
    expect(credentials.get(id)).toEqual({ token: 'new' });
    expect(apply).not.toHaveBeenCalled();
    expect(options.profiles!.login).not.toHaveBeenCalled();
    expect(pick.mock.calls[1]![0].usages[1]).toMatchObject({ status: 'ok' });
    expect(pick.mock.calls[1]![3]).toMatchObject({ selectedId: id, notice: expect.stringMatching(/login saved.*cancel/i) });
  });

  it('repairs missing usage credentials even for the active CLI profile', async () => {
    const id = 'claude/main';
    credentials.delete(id);
    pick.mockResolvedValueOnce({ action: 'switch', id });
    expect(await main(['switch', 'claude'], options)).toBe(0);
    expect(credentials.get(id)).toEqual({ token: 'new' });
    expect(stdout).toContain('already active');
    expect(apply).not.toHaveBeenCalled();
  });

  it.each(['wrong account', 'missing e-mail', 'cancelled', 'failed usage check', 'removed', 'save failed'])(
    'keeps the selected row and never switches on %s', async (reason) => {
      const id = 'claude/other';
      signOutOther();
      const provider = options.providers!.claude!;
      provider.needsRefresh = () => true;
      provider.refresh = async () => { throw new AuthExpiredError(); };
      provider.login = async () => {
        if (reason === 'cancelled') throw new Error('confidential response');
        if (reason === 'removed') accounts = accounts.filter((account) => accountId(account) !== id);
        const identity = reason === 'wrong account' ? 'me@example.com' : reason === 'missing e-mail' ? undefined : 'other@example.com';
        return { identity, credentials: { token: 'new' } };
      };
      if (reason === 'failed usage check') provider.fetchUsage = async () => { throw new Error('confidential response'); };
      if (reason === 'save failed') options.saveCredentials = async () => { throw new Error('Keychain unavailable'); };
      pick.mockResolvedValueOnce({ action: 'switch', id });
      expect(await main([], options)).toBe(0);
      expect(credentials.get(id)).toEqual({ token: 'other' });
      expect(credentials.get('claude/main')).toEqual({ token: 'main' });
      const context = pick.mock.calls[1]![3]!;
      expect(context.selectedId).toBe(id);
      expect(context.notice).toBeTruthy();
      expect(context.notice).not.toContain('confidential response');
      expect(options.profiles!.login).not.toHaveBeenCalled();
      expect(apply).not.toHaveBeenCalled();
    },
  );

  it('leaves ambiguous e-mail matches for explicit manual login', async () => {
    const id = 'claude/main';
    accounts.push({ provider: 'claude', label: 'team', identity: 'Me@Example.com' });
    credentials.delete(id);
    const login = vi.spyOn(options.providers!.claude!, 'login');
    pick.mockResolvedValueOnce({ action: 'switch', id });
    expect(await main([], options)).toBe(0);
    expect(pick.mock.calls[0]![0].manualLogins?.get(id)).toBe('aiu login claude --name main');
    expect(pick.mock.calls[0]![0].activeIds.has(id)).toBe(false);
    expect(stdout).toContain('\n  aiu login claude --name main\n');
    expect(login).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });

  it('rejects a different subscription even with a matching e-mail', async () => {
    const provider = options.providers!.chatgpt!;
    provider.login = async () => ({ identity: 'pro@example.com', credentials: { token: 'new' } });
    provider.sameSubscription = () => false;
    pick.mockResolvedValueOnce({ action: 'reauthorize', id: 'chatgpt/pro' });
    expect(await main([], options)).toBe(0);
    expect(credentials.get('chatgpt/pro')).toEqual({ token: 'pro' });
    expect(pick.mock.calls[1]![3]!.notice).toContain('Different subscription');
  });

  it('does not prompt for a usage login on exhausted limits or network errors', async () => {
    const provider = options.providers!.claude!;
    const login = vi.spyOn(provider, 'login');
    expect(await main(['switch', 'claude/main'], options)).toBe(0);
    provider.fetchUsage = async () => { throw new Error('Offline'); };
    pick.mockResolvedValueOnce({ action: 'switch', id: 'claude/other' });
    expect(await main([], options)).toBe(0);
    expect(login).not.toHaveBeenCalled();
    expect(apply).toHaveBeenCalledOnce();
  });

  it('does not prompt for an expired login in a script or with --auto', async () => {
    signOutOther();
    credentials.delete('claude/other');
    const login = vi.spyOn(options.providers!.claude!, 'login');
    expect(await main(['switch', 'claude/other'], { ...options, interactive: false })).toBe(1);
    expect(await main(['switch', 'claude', '--auto'], options)).toBe(1);
    expect(login).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });

  it('offers the correct manual command for each Grok source without touching the CLI login', async () => {
    accounts = [{ provider: 'grok', label: 'web' }];
    options.providers!.grok = { ...fakeProvider, id: 'grok', reportsIdentity: false };
    const account: Account = { provider: 'grok', label: 'cli@example.com', identity: 'cli@example.com' };
    options.grokCli = async () => ({ account, status: 'error', message: 'Login expired', loginRequired: true });
    pick.mockResolvedValueOnce({ action: 'switch', id: accountId(account) });
    expect(await main([], options)).toBe(0);
    expect(pick.mock.calls[0]![0].manualLogins).toEqual(new Map([
      ['grok/web', 'aiu login grok --name web'], ['grok/cli@example.com', 'grok login'],
    ]));
    expect(stdout).toContain('\n  grok login\n');
    expect(pick).toHaveBeenCalledOnce();
    expect(options.profiles!.login).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });

  it('directs every expired Grok login hint to the correct profile, including quoted paths', async () => {
    accounts = [];
    vi.stubEnv('GROK_HOME', '/current');
    const original = "/old team's/$(echo injected)";
    const command = "GROK_HOME='/old team'\\''s/$(echo injected)' grok login";
    options.grokHomes = async () => ['/current', original];
    options.grokCli = async (home) => {
      const email = home === original ? 'old@example.com' : 'active@example.com';
      return {
        account: { provider: 'grok', label: email, identity: email },
        status: 'error', message: 'Login expired', loginRequired: true, hint: 'grok login',
      };
    };
    expect(await main(['--json'], options)).toBe(0);
    expect(JSON.parse(stdout).accounts).toMatchObject([
      { active: true, hint: 'grok login' }, { active: false, hint: command },
    ]);
    stdout = '';
    expect(await main(['-p'], options)).toBe(0);
    expect(stdout).toContain(command);
    stdout = '';
    const id = 'grok/old@example.com';
    pick.mockResolvedValueOnce({ action: 'switch', id });
    expect(await main([], options)).toBe(0);
    expect(pick.mock.calls[0]![0].manualLogins?.get(id)).toBe(command);
    expect(stdout).toContain(`\n  ${command}\n`);
    expect(await main(['switch', id], options)).toBe(1);
    expect(stderr).toContain(command);
    expect(process.env.GROK_HOME).toBe('/current');
    expect(apply).not.toHaveBeenCalled();
    expect(options.profiles!.login).not.toHaveBeenCalled();
  });

  it('prints the intact Grok command after closing an 80-column picker', async () => {
    accounts = [];
    const home = '/example/demo/Shared Team Grok/profile/CLI';
    const label = 'old@example.com';
    options.grokHomes = async () => ['/current', home];
    options.grokCli = async (path) => path === home ? {
      account: { provider: 'grok', label, identity: label },
      status: 'error', message: 'Login expired', loginRequired: true, hint: 'grok login',
    } : null;
    const tty = terminal();
    tty.output.columns = 80;
    pick.mockImplementationOnce((data, now, color, context) => {
      const selection = pickAccount(data, now, color, { ...context, ...tty.streams });
      tty.input.write('\x1b[B\r');
      return selection;
    });
    expect(await main([], options)).toBe(0);
    const screen = tty.screen();
    expect(screen).toContain('Enter Show login command');
    expect(screen).not.toContain('GROK_HOME=');
    expect(stdout.split('\n')).toContain(`  GROK_HOME='${home}' grok login`);
    expect(pick).toHaveBeenCalledOnce();
    expect(apply).not.toHaveBeenCalled();
  });

  it('resumes on the same row if a separate CLI login is cancelled', async () => {
    options.profiles!.status = async () => null;
    options.profiles!.login = async () => { throw new Error('CLI login cancelled'); };
    pick.mockResolvedValueOnce({ action: 'switch', id: 'claude/other' });
    expect(await main([], options)).toBe(0);
    expect(pick.mock.calls[1]![3]).toMatchObject({ selectedId: 'claude/other', notice: 'CLI login cancelled' });
    expect(apply).not.toHaveBeenCalled();
  });

  it('filters before querying limits and cancels without changing the environment', async () => {
    expect(await main(['switch', 'codex'], options)).toBe(0);
    expect(locks).toEqual(['chatgpt__pro']);
    expect(toolCommands).toEqual(['codex --version @3000']);
    expect(pick.mock.calls[0]![0].usages.map((usage) => usage.account.label)).toEqual(['pro']);
    expect(apply).not.toHaveBeenCalled();
    expect(stdout).toBe('');
  });

  it.each(['chatgpt/pro', 'codex/pro'])('switches directly to %s without asking for input', async (id) => {
    expect(await main(['switch', id], { ...options, interactive: false })).toBe(0);
    expect(apply).toHaveBeenCalledWith('chatgpt', join(dir, 'profiles', 'chatgpt', 'pro'), expect.any(Function));
    expect(pick).not.toHaveBeenCalled();
    expect(toolCommands).toEqual([]);
  });

  it('shows the same verified active accounts in JSON without making changes', async () => {
    expect(await main(['--json'], options)).toBe(0);
    expect(JSON.parse(stdout).accounts.map((row: { active: boolean }) => row.active)).toEqual([true, false, false]);
    expect(pick).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });

  it('does nothing when the account is already active or was not found', async () => {
    expect(await main(['switch', 'claude/main'], options)).toBe(0);
    expect(stdout).toContain('already active');
    expect(await main(['switch', 'claude/wrong'], options)).toBe(1);
    expect(stderr).toContain('No such account');
    expect(apply).not.toHaveBeenCalled();
  });

  it('switches all recommended accounts with --auto and no interactive input', async () => {
    expect(await main(['switch', '--auto'], { ...options, interactive: false })).toBe(0);
    expect(apply.mock.calls.map(([provider]) => provider)).toEqual(['claude', 'chatgpt']);
    expect(toolCommands).toEqual([]);
    expect(pick).not.toHaveBeenCalled();
    expect(options.profiles!.login).not.toHaveBeenCalled();
  });

  it('switches back to the original Grok login and marks only the first home active', async () => {
    vi.stubEnv('GROK_HOME', '/current');
    vi.stubEnv('AIU_BASE_GROK_HOME', '/original');
    vi.stubEnv('GROK_CLI_CHAT_PROXY_BASE_URL', undefined);
    options.grokHomes = async () => ['/current', '/original'];
    options.grokCli = async (home) => {
      const email = home === '/current' ? 'one@example.com' : 'two@example.com';
      return { account: { provider: 'grok', label: email, identity: email }, status: 'ok', limits: [] };
    };
    options.profiles!.status = async (_, home) => signedInAs(home === '/original' ? 'two@example.com' : null);
    pick.mockResolvedValueOnce({ action: 'switch', id: 'grok/two@example.com' });
    expect(await main(['switch', 'grok'], options)).toBe(0);
    expect(pick.mock.calls[0]![0].activeIds).toEqual(new Set(['grok/one@example.com']));
    expect(apply).toHaveBeenCalledWith('grok', '/original', expect.any(Function));
  });

  it('continues past an unverified profile in automatic mode without opening a browser', async () => {
    const profiles = options.profiles!;
    const original = profiles.status;
    profiles.status = async (provider, home) => provider === 'claude' ? null : original(provider, home);
    expect(await main(['switch', '--auto'], options)).toBe(1);
    expect(apply.mock.calls.map(([provider]) => provider)).toEqual(['chatgpt']);
    expect(stderr).toContain('aiu switch claude/other');
    expect(profiles.login).not.toHaveBeenCalled();
  });

  it('never applies an unverified login', async () => {
    options.profiles!.status = async () => null;
    options.profiles!.login = vi.fn(async () => {});
    expect(await main(['switch', 'claude/other'], options)).toBe(1);
    expect(stderr).toContain('unchanged');
    expect(apply).not.toHaveBeenCalled();
  });

  it('reports a skipped service and refuses an empty auto selection', async () => {
    accounts = accounts.slice(0, 1);
    expect(await main(['switch', '--auto'], options)).toBe(1);
    expect(stdout).toContain('claude: skipped (limits exhausted)');
    expect(stderr).toContain('No usable recommendation');
    expect(apply).not.toHaveBeenCalled();
  });

  it('does not claim success when the shell integration is absent', async () => {
    apply.mockReturnValueOnce(false);
    expect(await main(['switch', 'codex/pro'], options)).toBe(1);
    expect(stdout).toContain('current shell has not changed');
  });

  it('rejects invalid options and redirected input before querying any accounts', async () => {
    for (const argv of [
      ['--print', '--json'], ['switch', '-p'], ['--name', 'work'], ['update', '--print'],
      ['switch'], ['switch', 'nope'], ['switch', 'codex/'], ['switch', 'claude/main/extra'],
      ['switch', '--auto', 'claude/main'], ['switch', '--json'], ['remove', 'claude/main', '--auto'],
    ]) expect(await main(argv, { ...options, interactive: false })).toBe(2);
    expect(locks).toEqual([]);
    expect(apply).not.toHaveBeenCalled();
  });

  describe('adding an account from the picker', () => {
    let io: FakeLoginIO;
    const signInAs = (identity: string | undefined, service: 'claude' | 'chatgpt' = 'claude') => {
      options.providers![service]!.login = async () => ({ credentials: { token: 'new' }, ...(identity ? { identity } : {}) });
    };
    /** Adds an account of the service and returns what the picker reopened with. */
    const add = async (provider: Account['provider'], id = 'claude/main') => {
      pick.mockResolvedValueOnce({ action: 'add', provider, id });
      expect(await main([], options)).toBe(0);
      expect(pick).toHaveBeenCalledTimes(2);
      const [data, , , context] = pick.mock.calls[1]!;
      return { ids: data.usages.map((row) => accountId(row.account)), rows: data.usages, active: data.activeIds, data, context: context! };
    };
    const untouched = () => {
      expect([...credentials.keys()]).toEqual(['claude/main', 'claude/other', 'chatgpt/pro']);
      expect([...credentials.values()]).toEqual([{ token: 'main' }, { token: 'other' }, { token: 'pro' }]);
      expect(accounts.map(accountId)).toEqual(['claude/main', 'claude/other', 'chatgpt/pro']);
    };

    beforeEach(() => {
      io = fakeLoginIO();
      options.io = io;
    });

    it('saves the login under its e-mail and returns to the new row with its limits', async () => {
      signInAs('New@Example.com');
      toolVersions.claude = '2.1.330 (Claude Code)';
      const { rows, ids, context } = await add('claude');
      expect(pick.mock.calls[0]![3]).toMatchObject({ addable: ['claude', 'chatgpt'] });
      expect(credentials.get('claude/new@example.com')).toEqual({ token: 'new' });
      expect(accounts.at(-1)).toEqual({ provider: 'claude', label: 'new@example.com', identity: 'New@Example.com' });
      expect(rows[ids.indexOf('claude/new@example.com')]).toMatchObject({ status: 'ok', limits: [{ percent: 15 }] });
      expect(context).toMatchObject({
        selectedId: 'claude/new@example.com', notice: '✓ Added claude/new@example.com.',
        tools: [expect.objectContaining({ id: 'claude', installed: '2.1.330' })],
      });
      expect(io.questions).toEqual([]);
      expect(apply).not.toHaveBeenCalled();
      expect(options.profiles!.login).not.toHaveBeenCalled();
    });

    it('marks the new account active when the CLI is signed in to it', async () => {
      signInAs('new@example.com');
      const status = options.profiles!.status;
      options.profiles!.status = async (service, home) => (service === 'claude' ? signedInAs('new@example.com') : status(service, home));
      expect((await add('claude')).active).toEqual(new Set(['claude/new@example.com']));
      expect(pick.mock.calls[0]![0].activeIds).toEqual(new Set());
    });

    it('asks before renewing an account that is already added', async () => {
      signInAs('Me@Example.com');
      io.answers = [''];
      const { context, ids } = await add('claude', 'claude/other');
      expect(io.questions).toEqual([expect.stringContaining('Press Enter to renew claude/main')]);
      expect(io.printed.join('\n')).toMatch(/me@example\.com.*already added as claude\/main.*switch accounts in the browser/s);
      expect(credentials.get('claude/main')).toEqual({ token: 'new' });
      expect(ids).toHaveLength(3);
      expect(context).toMatchObject({ selectedId: 'claude/main', notice: '✓ Renewed the login of claude/main.' });
    });

    it('adds a second account with the same e-mail under a new label, asking again about unusable ones', async () => {
      signInAs('me@example.com');
      io.answers = ['Bad Name', 'other', ' Team '];
      const { context } = await add('claude');
      expect(io.questions).toHaveLength(3);
      expect(io.printed.join('\n')).toMatch(/cannot switch.*Invalid label.*claude\/other already exists for other@example\.com\. Choose another label\./s);
      expect(credentials.get('claude/main')).toEqual({ token: 'main' });
      expect(credentials.get('claude/other')).toEqual({ token: 'other' });
      expect(credentials.get('claude/team')).toEqual({ token: 'new' });
      expect(context).toMatchObject({ selectedId: 'claude/team', notice: '✓ Added claude/team.' });
    });

    it('does not replace the login of a different subscription with the same e-mail', async () => {
      signInAs('pro@example.com', 'chatgpt');
      options.providers!.chatgpt!.sameSubscription = () => false;
      io.answers = ['pro', 'team'];
      const { context } = await add('chatgpt');
      expect(io.printed.join('\n').match(/chatgpt\/pro is a different subscription with the same e-mail\. Choose another label\./g)).toHaveLength(2);
      expect(io.printed.join('\n')).not.toContain('switch accounts in the browser');
      expect(io.questions).toEqual(Array(2).fill('New label for this account, e.g. team: '));
      expect(credentials.get('chatgpt/pro')).toEqual({ token: 'pro' });
      expect(context.selectedId).toBe('chatgpt/team');
    });

    it('says what is wrong with the stored login it cannot compare the new one with', async () => {
      signInAs('pro@example.com', 'chatgpt');
      options.providers!.chatgpt!.sameSubscription = () => true;
      options.loadCredentials = async (id) => {
        if (id === 'chatgpt/pro') throw new Error('Stored login for chatgpt/pro is corrupted');
        return credentials.get(id) ?? null;
      };
      const { context } = await add('chatgpt');
      untouched();
      expect(context.notice).toBe('Stored login for chatgpt/pro is corrupted');
    });

    it('returns with the saved account when Ctrl+C stops loading its limits', async () => {
      signInAs('new@example.com');
      const provider = options.providers!.claude!;
      const working = provider.fetchUsage;
      const endsAt = new Date(NOW.getTime() + 86_400_000);
      // The terminal sends Ctrl+C to a running claude auth status as well, so the check after the login fails.
      options.profiles!.status = async (service) =>
        (service === 'claude' && !credentials.has('claude/new@example.com') ? signedInAs('me@example.com', endsAt) : null);
      provider.fetchUsage = async (value, signal) => {
        if ((value as { token: string }).token !== 'new') return working(value, signal);
        process.emit('SIGINT', 'SIGINT');
        signal.throwIfAborted();
        throw new Error('Not aborted');
      };
      const { ids, active, data, context } = await add('claude');
      expect(stderr).toContain('Loading limits');
      expect(credentials.get('claude/new@example.com')).toEqual({ token: 'new' });
      expect(ids).toContain('claude/new@example.com');
      expect(active).toEqual(new Set(['claude/main']));
      expect(data.cliLoginEnds).toEqual(new Map([['claude/main', endsAt]]));
      expect(context).toMatchObject({ selectedId: 'claude/new@example.com', notice: '✓ Added claude/new@example.com.' });
      // The open picker loads them right away instead of in a minute.
      expect(data.checkedAt.getTime() + context.live!.intervalMs).toBeLessThanOrEqual(NOW.getTime());
      expect(process.listenerCount('SIGINT')).toBe(0);
    });

    it('has no default when several accounts use the e-mail', async () => {
      accounts.push({ provider: 'claude', label: 'team', identity: 'me@example.com' });
      signInAs('me@example.com');
      io.answers = ['', 'team'];
      const { context } = await add('claude');
      expect(io.printed.join('\n')).toContain('(main, team)');
      expect(io.questions[0]).not.toContain('Press Enter');
      expect(credentials.get('claude/main')).toEqual({ token: 'main' });
      expect(credentials.get('claude/team')).toEqual({ token: 'new' });
      expect(context.notice).toBe('✓ Renewed the login of claude/team.');
    });

    it.each([
      ['no e-mail', undefined],
      ['an e-mail too long for a label', `${'a'.repeat(60)}@example.com`],
    ])('asks for a label after a login with %s', async (_name, identity) => {
      signInAs(identity);
      io.answers = ['work'];
      expect((await add('claude')).context.selectedId).toBe('claude/work');
      expect(credentials.get('claude/work')).toEqual({ token: 'new' });
    });

    it('never takes over a label that spells the e-mail but belongs to another account', async () => {
      accounts[1] = { provider: 'claude', label: 'new@example.com', identity: 'other@example.com' };
      signInAs('new@example.com');
      io.answers = ['new'];
      expect((await add('claude')).context.selectedId).toBe('claude/new');
      expect(io.questions).toEqual(['New label for this account, e.g. team: ']);
      expect(accounts.map(accountId)).toContain('claude/new@example.com');
    });

    it('asks for the label of a Grok session before its cookie', async () => {
      const login = vi.fn<Provider<unknown>['login']>(async () => {
        expect(io.questions).toHaveLength(2);
        return { credentials: { token: 'cookie' } };
      });
      accounts.push({ provider: 'grok', label: 'web' });
      options.providers!.grok = { ...(fakeProvider as Provider<unknown>), id: 'grok', reportsIdentity: undefined, login };
      io.answers = ['web', 'work'];
      const { context } = await add('grok');
      expect(io.printed.join('\n')).toMatch(/grok login.*grok\/web already exists/s);
      expect(credentials.has('grok/web')).toBe(false);
      expect(credentials.get('grok/work')).toEqual({ token: 'cookie' });
      expect(context).toMatchObject({ selectedId: 'grok/work', notice: '✓ Added grok/work.' });
    });

    it.each(['failed login', 'cancelled question', 'Ctrl+C in the browser step', 'failed save', 'failed account list'])(
      'returns to the row it was on and changes nothing after a %s', async (reason) => {
        signInAs(reason === 'cancelled question' ? 'me@example.com' : 'new@example.com');
        io.answers = [new Error('confidential response')];
        const provider = options.providers!.claude!;
        if (reason === 'failed login') provider.login = async () => { throw new Error('confidential response'); };
        if (reason === 'Ctrl+C in the browser step') {
          provider.login = async (loginIO) => {
            process.emit('SIGINT', 'SIGINT');
            expect(loginIO.signal?.aborted).toBe(true);
            return { credentials: { token: 'new' }, identity: 'new@example.com' };
          };
        }
        if (reason === 'failed save') options.saveCredentials = async () => { throw new Error('Keychain unavailable'); };
        if (reason === 'failed account list') options.upsertAccount = async () => { throw new Error('disk full'); };
        const { context } = await add('claude', 'claude/other');
        untouched();
        expect(context.selectedId).toBe('claude/other');
        expect(context.notice).toMatch(/No account added|Keychain unavailable|disk full/);
        expect(context.notice).not.toContain('confidential response');
        expect(process.listenerCount('SIGINT')).toBe(0);
      },
    );

    it('keeps the limits on screen when loading them after the login fails', async () => {
      signInAs('new@example.com');
      pick.mockImplementationOnce(async () => {
        options.providers!.claude!.fetchUsage = async () => { throw new Error('Offline'); };
        return { action: 'add', provider: 'claude', id: 'claude/main' };
      });
      expect(await main([], options)).toBe(0);
      const rows = new Map(pick.mock.calls[1]![0].usages.map((row) => [accountId(row.account), row]));
      expect(rows.get('claude/main')).toMatchObject({ status: 'ok', limits: [{ percent: 100 }] });
      expect(rows.get('claude/new@example.com')).toMatchObject({ status: 'error', message: 'Offline' });
      expect(pick.mock.calls[1]![3]!.notice).toBe('✓ Added claude/new@example.com.');
    });

    it.each([['claude', 'claude'], ['codex', 'chatgpt']])('offers only the filtered service of aiu switch %s', async (name, service) => {
      expect(await main(['switch', name], options)).toBe(0);
      expect(pick.mock.calls[0]![3]!.addable).toEqual([service]);
    });

    it.each([[[]], [['switch']], [['switch', 'claude']]])('opens the picker without any account (args: %j)', async (argv) => {
      accounts = [];
      signInAs('new@example.com');
      pick.mockResolvedValueOnce({ action: 'add', provider: 'claude' });
      expect(await main(argv, options)).toBe(0);
      expect(pick.mock.calls[0]![0].usages).toEqual([]);
      expect(pick.mock.calls[1]![0].usages).toMatchObject([{ account: { label: 'new@example.com' }, status: 'ok' }]);
      expect(stdout + stderr).toBe('Loading limits…\n');
    });

    it('still prints how to add the first account outside the picker', async () => {
      accounts = [];
      expect(await main(['-p'], options)).toBe(0);
      expect(await main([], { ...options, interactive: false })).toBe(0);
      expect(stdout.match(/No accounts yet\. Add one with: aiu login/g)).toHaveLength(2);
      expect(await main(['switch', '--auto'], options)).toBe(1);
      expect(await main(['switch', 'claude/main'], options)).toBe(1);
      expect(stderr.match(/No accounts yet\. Add one with: aiu login/g)).toHaveLength(2);
      expect(pick).not.toHaveBeenCalled();
    });
  });

  describe('live refresh', () => {
    const LATER = new Date(NOW.getTime() + 60_000);
    let clock: Date;
    const percents = (rows: AccountUsage[]) => rows.map((row) => (row.status === 'ok' ? row.limits[0]!.percent : row.message));
    const reports = (percent: number) => {
      options.providers!.claude!.fetchUsage = async () => ({ limits: [session(percent, 2)] });
    };

    beforeEach(() => {
      clock = NOW;
      options.now = () => clock;
    });

    it('hands the picker a load that reads only the limits again and keeps the state in step', async () => {
      toolVersions.claude = '2.1.330 (Claude Code)';
      const status = vi.spyOn(options.profiles!, 'status');
      const grokCli = vi.fn<CliDeps['grokCli']>(async () => null);
      const signal = new AbortController().signal;
      let next: PickerData | undefined;
      pick.mockImplementationOnce(async (data, _now, _color, context) => {
        const live = context!.live!;
        expect(data).toMatchObject({ updatedAt: NOW, checkedAt: NOW });
        expect(live.intervalMs).toBe(60_000);
        expect(live.now()).toBe(NOW);
        const versionChecks = toolCommands.length;
        const profileChecks = status.mock.calls.length;
        reports(77);
        clock = LATER;
        next = await live.load(signal);
        expect(toolCommands).toHaveLength(versionChecks);
        expect(status).toHaveBeenCalledTimes(profileChecks);
        return { action: 'reauthorize', id: 'chatgpt/pro' };
      });
      options.providers!.chatgpt!.login = async () => ({ identity: 'pro@example.com', credentials: { token: 'new' } });

      expect(await main([], { ...options, grokCli })).toBe(0);

      expect(percents(next!.usages)).toEqual([77, 77, 15]);
      expect(next).toMatchObject({ activeIds: new Set(['claude/main']), updatedAt: LATER, checkedAt: LATER });
      expect(next!.failure).toBeUndefined();
      expect(grokCli).toHaveBeenLastCalledWith(dir, signal);
      const [data, , , context] = pick.mock.calls[1]!;
      expect(percents(data.usages)).toEqual([77, 77, 15]);
      expect(data).toMatchObject({ activeIds: new Set(['claude/main']), updatedAt: LATER, checkedAt: LATER });
      expect(context!.tools).toEqual([expect.objectContaining({ id: 'claude', installed: '2.1.330' })]);
    });

    it('reloads only the filtered service of aiu switch codex', async () => {
      pick.mockImplementationOnce(async (_data, _now, _color, context) => {
        const next = await context!.live!.load(new AbortController().signal);
        expect(next.usages.map((usage) => accountId(usage.account))).toEqual(['chatgpt/pro']);
        return null;
      });
      expect(await main(['switch', 'codex'], options)).toBe(0);
      expect(pick).toHaveBeenCalledOnce();
    });

    it('keeps the last good limits and says which accounts could not be refreshed', async () => {
      pick.mockImplementationOnce(async (data, _now, _color, context) => {
        options.providers!.claude!.fetchUsage = async () => { throw new Error('Offline'); };
        clock = LATER;
        const next = await context!.live!.load(new AbortController().signal);
        expect(next.usages).toEqual(data.usages);
        expect(next).toMatchObject({
          updatedAt: NOW, checkedAt: LATER, failure: 'Could not refresh 2 accounts. claude/main: Offline',
        });
        return null;
      });
      expect(await main([], options)).toBe(0);
      expect(pick).toHaveBeenCalledOnce();
    });

    it('ignores a reload that the closing picker aborted', async () => {
      pick.mockImplementationOnce(async (data, _now, _color, context) => {
        reports(77);
        clock = LATER;
        const controller = new AbortController();
        controller.abort();
        const requests = vi.spyOn(options.providers!.claude!, 'fetchUsage');
        const next = await context!.live!.load(controller.signal);
        expect(requests).not.toHaveBeenCalled();
        expect(next.usages).toEqual(data.usages);
        expect(next).toMatchObject({ updatedAt: NOW, checkedAt: NOW });
        expect(next.failure).toBeUndefined();
        return { action: 'reauthorize', id: 'chatgpt/pro' };
      });
      options.providers!.chatgpt!.login = async () => ({ identity: 'pro@example.com', credentials: { token: 'new' } });
      expect(await main([], options)).toBe(0);
      expect(percents(pick.mock.calls[1]![0].usages)).toEqual([100, 15, 15]);
    });

    it('keeps the schedule and the age of the other rows across a reauthorization', async () => {
      pick.mockImplementationOnce(async () => {
        clock = LATER;
        return { action: 'reauthorize', id: 'claude/main' };
      });
      expect(await main([], options)).toBe(0);
      expect(pick.mock.calls[1]![0]).toMatchObject({ updatedAt: NOW, checkedAt: NOW });
      expect(pick.mock.calls[1]![3]!.notice).toContain('Limits updated');
    });

    it('counts a reauthorized row as fresh again', async () => {
      const LATEST = new Date(LATER.getTime() + 30_000);
      pick.mockImplementationOnce(async (_data, _now, _color, context) => {
        const working = options.providers!.claude!.fetchUsage;
        options.providers!.claude!.fetchUsage = async (value, signal) => {
          if ((value as { token: string }).token === 'main') throw new Error('Offline');
          return working(value, signal);
        };
        clock = LATER;
        const next = await context!.live!.load(new AbortController().signal);
        expect(next).toMatchObject({ updatedAt: NOW, checkedAt: LATER });
        options.providers!.claude!.fetchUsage = working;
        clock = LATEST;
        return { action: 'reauthorize', id: 'claude/main' };
      });
      options.providers!.claude!.login = async () => ({ identity: 'me@example.com', credentials: { token: 'new' } });
      expect(await main([], options)).toBe(0);
      expect(pick.mock.calls[1]![0]).toMatchObject({ updatedAt: LATER, checkedAt: LATER });
    });

    it('offers no refresh outside the picker', async () => {
      expect(await main(['-p'], options)).toBe(0);
      expect(stdout).not.toMatch(/Updated|refresh/i);
    });
  });
});
