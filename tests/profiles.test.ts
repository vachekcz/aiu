import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeAccounts, claudeStatusEmail, findProfile, grokHomes, nativeProfiles, type ProfileDeps } from '../src/profiles.ts';
import { HOME_VARIABLE } from '../src/shell.ts';
import type { Account } from '../src/types.ts';
import { SHELL_TEST_TIMEOUT_MS } from './helpers/shell.ts';
import { tempDir } from './helpers/tempDir.ts';

const work: Account = { provider: 'claude', label: 'work', identity: 'Work@example.com' };
let dir: string;
let profiles: ProfileDeps;

beforeEach(async () => {
  dir = await tempDir({ config: true });
  vi.stubEnv('HOME', dir);
  vi.stubEnv('GROK_CLI_CHAT_PROXY_BASE_URL', undefined);
  for (const variable of Object.values(HOME_VARIABLE)) {
    vi.stubEnv(variable, undefined);
    vi.stubEnv(`AIU_BASE_${variable}`, undefined);
  }
  profiles = { email: vi.fn(async () => null), login: vi.fn(async () => {}) };
});

afterEach(() => { vi.unstubAllEnvs(); });

describe('active CLI identities', () => {
  it('uses the current profile, matches by identity and ignores a different unavailable tool', async () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', '/user/current');
    profiles.email = vi.fn(async (provider, home) => {
      if (provider === 'chatgpt') throw new Error('missing');
      return home === '/user/current' ? 'work@example.com' : null;
    });
    const accounts: Account[] = [work, { ...work, provider: 'chatgpt' }, { ...work, label: 'other', identity: 'other@example.com' }];
    expect(await activeAccounts(accounts, profiles)).toEqual(new Set(['claude/work']));
    expect(profiles.email).toHaveBeenCalledTimes(2);
  });

  it('neither marks nor switches ambiguous subscriptions', async () => {
    profiles.email = async () => 'work@example.com';
    const accounts = [work, { ...work, label: 'team' }];
    expect(await activeAccounts(accounts, profiles)).toEqual(new Set());
    await expect(findProfile(work, accounts, profiles, true, vi.fn())).rejects.toThrow('share that e-mail');
    expect(profiles.login).not.toHaveBeenCalled();
  });
});

describe('claude auth status', () => {
  const now = new Date('2026-11-18T22:00:00Z');
  const status = (fields: Record<string, unknown> = {}) =>
    JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'work@example.com', ...fields });

  it.each([
    ['a login that still runs', { loginExpiresAt: '2026-11-18T22:00:01Z' }],
    ['a version that does not report the end', {}],
    ['an end it cannot read', { loginExpiresAt: 'soon' }],
  ])('accepts %s', (_name, fields) => {
    expect(claudeStatusEmail(status(fields), now)).toBe('work@example.com');
  });

  it.each([
    ['a login that has ended, although Claude Code still reports it', { loginExpiresAt: '2026-11-18T22:00:00Z' }],
    ['a signed-out profile', { loggedIn: false }],
    ['an API key', { authMethod: 'api_key' }],
  ])('counts %s as signed out', (_name, fields) => {
    expect(claudeStatusEmail(status(fields), now)).toBeNull();
  });
});

describe('profile selection', () => {
  it('restores a custom starting profile before considering the default', async () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', '/other');
    vi.stubEnv('AIU_BASE_CLAUDE_CONFIG_DIR', '/original');
    profiles.email = async () => 'work@example.com';
    expect(await findProfile(work, [work], profiles, false, vi.fn())).toBe('/original');
  });

  it('can return to an unset profile variable', async () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', '/other');
    profiles.email = async (_, path) => path ? null : 'work@example.com';
    expect(await findProfile(work, [work], profiles, false, vi.fn())).toBeUndefined();
  });

  it('uses matching metadata only after checking the actual Claude CLI identity', async () => {
    const first = join(dir, '.claude-profiles', 'secondary');
    const second = join(dir, '.claude-quotabar-local');
    for (const home of [first, second]) {
      await mkdir(home, { recursive: true });
      await writeFile(join(home, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: work.identity } }));
    }
    profiles.email = async (_, path) => path === second ? 'work@example.com' : 'different@example.com';
    expect(await findProfile(work, [work], profiles, false, vi.fn())).toBe(second);
    expect(profiles.login).not.toHaveBeenCalled();
  });

  it('never initiates login unless explicitly allowed', async () => {
    await expect(findProfile(work, [work], profiles, false, vi.fn())).rejects.toThrow('aiu switch claude/work');
    expect(profiles.login).not.toHaveBeenCalled();
  });

  it('creates an independent Codex home using the keyring and verifies it after native login', async () => {
    const account: Account = { ...work, provider: 'chatgpt' };
    const home = join(dir, 'profiles', 'chatgpt', 'work');
    profiles.login = vi.fn(async () => {
      expect(await readFile(join(home, 'config.toml'), 'utf8')).toContain('cli_auth_credentials_store = "keyring"');
      profiles.email = async (_, path) => path === home ? 'work@example.com' : null;
    });
    expect(await findProfile(account, [account], profiles, true, vi.fn())).toBe(home);
    expect(profiles.login).toHaveBeenCalledWith('chatgpt', home, 'work@example.com');
    expect(await findProfile(account, [account], profiles, false, vi.fn())).toBe(home);
    expect(profiles.login).toHaveBeenCalledTimes(1);
  });

  it.each([
    'cli_auth_credentials_store = "file"\n[profiles.secondary]\ncli_auth_credentials_store = "keyring"',
    '[profiles.secondary]\ncli_auth_credentials_store = "keyring"',
    'instructions = """\ncli_auth_credentials_store = "keyring"\n"""',
    'cli_auth_credentials_store = "keyring"\ncli_auth_credentials_store = "file"',
  ])('refuses ambiguous or non-root Codex keyring settings: %s', async (content) => {
    const account: Account = { ...work, provider: 'chatgpt' };
    const home = join(dir, 'profiles', 'chatgpt', 'work');
    await mkdir(home, { recursive: true });
    const config = join(home, 'config.toml');
    await writeFile(config, content);
    await expect(findProfile(account, [account], profiles, true, vi.fn())).rejects.toThrow('keyring');
    expect(profiles.login).not.toHaveBeenCalled();
    expect(await readFile(config, 'utf8')).toBe(content);
  });

  it('accepts a root keyring setting before Codex-generated tables', async () => {
    const account: Account = { ...work, provider: 'chatgpt' };
    const home = join(dir, 'profiles', 'chatgpt', 'work');
    await mkdir(home, { recursive: true });
    const content = '# Codex\n\ncli_auth_credentials_store = "keyring"\n[projects."/example"]\ntrust_level = "trusted"\n';
    await writeFile(join(home, 'config.toml'), content);
    profiles.login = vi.fn(async () => { profiles.email = async () => work.identity!; });
    expect(await findProfile(account, [account], profiles, true, vi.fn())).toBe(home);
    expect(profiles.login).toHaveBeenCalledOnce();
    expect(await readFile(join(home, 'config.toml'), 'utf8')).toBe(content);
  });

  it('refuses a symlinked Codex configuration even if its target currently uses the keyring', async () => {
    const account: Account = { ...work, provider: 'chatgpt' };
    const home = join(dir, 'profiles', 'chatgpt', 'work');
    await mkdir(home, { recursive: true });
    const other = join(dir, 'other.toml');
    await writeFile(other, 'cli_auth_credentials_store = "keyring"\n');
    await symlink(other, join(home, 'config.toml'));
    await expect(findProfile(account, [account], profiles, true, vi.fn())).rejects.toThrow('config.toml');
    expect(profiles.login).not.toHaveBeenCalled();
  });

  it('never creates a Codex configuration through a symlinked managed parent', async () => {
    const account: Account = { ...work, provider: 'chatgpt' };
    await mkdir(join(dir, 'profiles'));
    await symlink(dir, join(dir, 'profiles', 'chatgpt'));
    await expect(findProfile(account, [account], profiles, true, vi.fn())).rejects.toThrow('Invalid CLI profile');
    await expect(readFile(join(dir, 'work', 'config.toml'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(profiles.login).not.toHaveBeenCalled();
  });

  it.each(['trailing slash', 'dot segments', 'symlink', 'default symlink'])('never signs in over an unverified active profile via %s', async (alias) => {
    const home = join(dir, 'profiles', 'claude', 'work');
    await mkdir(home, { recursive: true });
    if (alias === 'trailing slash') vi.stubEnv('CLAUDE_CONFIG_DIR', home + '/');
    if (alias === 'dot segments') vi.stubEnv('CLAUDE_CONFIG_DIR', home + '/missing/..');
    if (alias === 'symlink' || alias === 'default symlink') {
      const link = join(dir, '.claude');
      await symlink(home, link);
      if (alias === 'symlink') vi.stubEnv('CLAUDE_CONFIG_DIR', link);
    }
    await expect(findProfile(work, [work], profiles, true, vi.fn())).rejects.toThrow('current CLI profile');
    expect(profiles.login).not.toHaveBeenCalled();
  });

  it.each([['chatgpt', '.codex'], ['grok', '.grok']] as const)('never signs in to %s over its default directory %s', async (provider, directory) => {
    const account: Account = { ...work, provider };
    const home = join(dir, 'profiles', provider, 'work');
    await mkdir(home, { recursive: true });
    await symlink(home, join(dir, directory));
    await expect(findProfile(account, [account], profiles, true, vi.fn())).rejects.toThrow('current CLI profile');
    expect(profiles.login).not.toHaveBeenCalled();
  });

  it.each([
    ['chatgpt', 'codex', 'CODEX_HOME'],
    ['grok', 'grok', 'GROK_HOME'],
  ] as const)('signs in to %s with the %s command', { timeout: SHELL_TEST_TIMEOUT_MS }, async (provider, command, variable) => {
    await writeFile(join(dir, command), `#!/bin/sh\necho "$* in $${variable}" > "$HOME/called"\n`, { mode: 0o700 });
    vi.stubEnv('PATH', dir);
    await nativeProfiles.login(provider, '/profile/home', 'work@example.com');
    expect(await readFile(join(dir, 'called'), 'utf8')).toBe('login in /profile/home\n');
  });

  it('rejects a wrong native login without returning a directory', async () => {
    profiles.email = async () => 'other@example.com';
    await expect(findProfile(work, [work], profiles, true, vi.fn())).rejects.toThrow('unchanged');
    expect(profiles.login).toHaveBeenCalledOnce();
  });

  it('does not replace another signed-in CLI account when a label is reused', async () => {
    await mkdir(join(dir, 'profiles', 'claude', 'work'), { recursive: true });
    profiles.email = async () => 'previous@example.com';
    await expect(findProfile(work, [work], profiles, true, vi.fn())).rejects.toThrow('different account');
    expect(profiles.login).not.toHaveBeenCalled();
  });

  it('rejects unsafe labels, redirected directories and unidentifiable cookies', async () => {
    const bad = { ...work, label: '../escape' };
    await expect(findProfile(bad, [bad], profiles, true, vi.fn())).rejects.toThrow('Invalid profile label');
    const root = join(dir, 'profiles', 'claude');
    await mkdir(root, { recursive: true });
    await symlink(dir, join(root, 'work'));
    await expect(findProfile(work, [work], profiles, true, vi.fn())).rejects.toThrow('Invalid CLI profile');
    const cookie: Account = { provider: 'grok', label: 'cookie' };
    await expect(findProfile(cookie, [cookie], profiles, true, vi.fn())).rejects.toThrow('No verifiable e-mail');
    expect(profiles.login).not.toHaveBeenCalled();
  });

  it('keeps the active Grok home first, honours a custom base and leaves both login files untouched', async () => {
    const home = join(dir, 'profiles', 'grok', 'work@example.com');
    const base = join(dir, 'original');
    await mkdir(home, { recursive: true });
    await mkdir(base);
    vi.stubEnv('GROK_HOME', base);
    expect(await grokHomes()).toEqual([base, home]);
    vi.stubEnv('AIU_BASE_GROK_HOME', base);
    vi.stubEnv('GROK_HOME', home);
    expect(await grokHomes()).toEqual([home, base]);
    const file = join(base, 'auth.json');
    const data = JSON.stringify({ 'https://auth.x.ai::local': { key: 'dummy', email: 'base@example.com' } });
    await writeFile(file, data);
    const account: Account = { provider: 'grok', label: 'base@example.com' };
    expect(await findProfile(account, [account], nativeProfiles, false, vi.fn())).toBe(base);
    expect(await readFile(file, 'utf8')).toBe(data);
  });

  it('only loads the current Grok account with a custom billing proxy', async () => {
    vi.stubEnv('GROK_CLI_CHAT_PROXY_BASE_URL', 'https://proxy.example.com/');
    vi.stubEnv('GROK_HOME', dir);
    vi.stubEnv('AIU_BASE_GROK_HOME', '/elsewhere');
    expect(await grokHomes()).toEqual([dir]);
    const account: Account = { provider: 'grok', label: 'other@example.com' };
    await expect(findProfile(account, [account], profiles, true, vi.fn())).rejects.toThrow('Unset GROK_CLI_CHAT_PROXY');
    expect(profiles.email).not.toHaveBeenCalled();
    expect(profiles.login).not.toHaveBeenCalled();
  });
});
