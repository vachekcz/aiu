import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { codexEmail } from './codexStatus.ts';
import { grokEmail } from './providers/grokCli.ts';
import { asDate, asRecord, asString } from './providers/parsing.ts';
import { HOME_VARIABLE, quoteProfilePath, quoteShell } from './shell.ts';
import { configDir } from './store/configDir.ts';
import { TOOL_OF } from './tools.ts';
import { accountId, LABEL_PATTERN, type Account, type ProviderId } from './types.ts';

const defaultGrokHome = () => join(homedir(), '.grok');
const profileRoot = (provider: ProviderId) => resolve(configDir(), 'profiles', provider);
const currentHome = (provider: ProviderId) => process.env[HOME_VARIABLE[provider]] || undefined;
const originalHome = (provider: ProviderId) => process.env[`AIU_BASE_${HOME_VARIABLE[provider]}`] || undefined;

export interface ProfileStatus {
  email: string;
  /** The latest date the CLI's own login is expected to end; it can end a few days earlier. Only Claude Code says so. */
  endsAt?: Date;
  /** The CLI still names the account, but its login has already ended. */
  ended?: true;
}

export interface ProfileDeps {
  /** Who the CLI is signed in as in this profile, or null. */
  status: (provider: ProviderId, home: string | undefined) => Promise<ProfileStatus | null>;
  login: (provider: ProviderId, home: string, email: string) => Promise<void>;
}

function profileEnv(provider: ProviderId, home?: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if (home) env[HOME_VARIABLE[provider]] = home;
  else delete env[HOME_VARIABLE[provider]];
  delete env.AIU_SWITCH_SHELL;
  return env;
}

/**
 * Reads the output of `claude auth status --json`. Claude Code keeps reporting a login as signed in after it
 * has ended, so the end date decides.
 */
export function claudeStatus(stdout: string, now: Date): ProfileStatus | null {
  const status = asRecord(JSON.parse(stdout));
  if (status?.loggedIn !== true || status.authMethod !== 'claude.ai') return null;
  const email = asString(status.email);
  if (!email) return null;
  const endsAt = asDate(status.loginExpiresAt);
  if (!endsAt) return { email };
  return endsAt <= now ? { email, ended: true } : { email, endsAt };
}

/** Only the tool itself handles its credentials. A failed status check leaves the active marker blank. */
async function profileStatus(provider: ProviderId, home?: string): Promise<ProfileStatus | null> {
  const env = profileEnv(provider, home);
  if (provider !== 'claude') {
    const email = await (provider === 'chatgpt' ? codexEmail(env) : grokEmail(home || defaultGrokHome()));
    return email ? { email } : null;
  }
  try {
    const { stdout } = await promisify(execFile)('claude', ['auth', 'status', '--json'], { env, timeout: 3000 });
    return claudeStatus(stdout, new Date());
  } catch {
    return null;
  }
}

async function nativeLogin(provider: ProviderId, home: string, email: string): Promise<void> {
  const command = TOOL_OF[provider];
  const args = provider === 'claude' ? ['auth', 'login', '--claudeai', '--email', email] : ['login'];
  // Ctrl+C reaches both foreground processes. Let the CLI clean up before reopening the picker.
  let cancelled = false;
  const cancel = () => { cancelled = true; };
  process.once('SIGINT', cancel);
  try {
    await new Promise<void>((success, fail) => {
      const child = spawn(command, args, { env: profileEnv(provider, home), stdio: 'inherit' });
      child.on('error', () => fail(new Error(`Could not start ${command}. Is it installed?`)));
      child.on('close', (code) => {
        if (code === 0 && !cancelled) success();
        else fail(new Error(`${command} login failed or cancelled`));
      });
    });
  } finally {
    process.off('SIGINT', cancel);
  }
}

export const nativeProfiles: ProfileDeps = { status: profileStatus, login: nativeLogin };

// A grok.com cookie has no identity. Only an e-mail label can be compared with the native login.
export function accountEmail(account: Account): string | undefined {
  const email = account.identity || account.label;
  return /^[^\s@]+@[^\s@]+$/.test(email) ? email.toLowerCase() : undefined;
}

export function matchingAccounts(accounts: Account[], provider: ProviderId, email: string): Account[] {
  return accounts.filter((account) => account.provider === provider && accountEmail(account) === email.toLowerCase());
}

/** The accounts the CLIs are signed in to in this terminal, by id. */
export async function activeAccounts(accounts: Account[], profiles: ProfileDeps): Promise<Map<string, ProfileStatus>> {
  const active = new Map<string, ProfileStatus>();
  const providers = new Set(accounts.map((account) => account.provider));
  await Promise.all([...providers].map(async (provider) => {
    const status = await profiles.status(provider, currentHome(provider)).catch(() => null);
    if (!status || status.ended) return;
    const matches = matchingAccounts(accounts, provider, status.email);
    if (matches.length === 1) active.set(accountId(matches[0]!), status);
  }));
  return active;
}

async function directories(parent: string, prefix = ''): Promise<string[]> {
  const entries = await readdir(parent, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory() && entry.name.startsWith(prefix)).map((entry) => join(parent, entry.name));
}

/** Include the original Grok CLI after a switch, so it remains visible and selectable. */
export async function grokHomes(): Promise<string[]> {
  const current = currentHome('grok') ?? defaultGrokHome();
  // A custom proxy is only trusted for the login the user explicitly configured it with.
  if (process.env.GROK_CLI_CHAT_PROXY_BASE_URL?.trim()) return [current];
  const managed = await directories(profileRoot('grok'));
  const original = originalHome('grok') ?? (managed.includes(current) ? defaultGrokHome() : current);
  return [...new Set([current, original, ...managed])];
}

/** Existing local Claude profiles are candidates only. Always verify the login with Claude Code. */
async function claudeHomes(email: string): Promise<string[]> {
  const homes = [
    ...await directories(join(homedir(), '.claude-profiles')),
    ...await directories(homedir(), '.claude-quotabar-'),
  ];
  const matches = [];
  for (const home of homes) {
    try {
      const config = asRecord(JSON.parse(await readFile(join(home, '.claude.json'), 'utf8')));
      if (asString(asRecord(config?.oauthAccount)?.emailAddress)?.toLowerCase() === email) matches.push(home);
    } catch {
      // Ignore missing or unreadable profile metadata.
    }
  }
  return matches;
}

/** A missing identity does not mean the active profile is safe to overwrite. */
async function prepareLoginHome(provider: ProviderId, home: string): Promise<void> {
  const active = currentHome(provider) ?? join(homedir(), `.${TOOL_OF[provider]}`);
  const inUse = 'Sign in again in the current CLI profile before switching.';
  if (home === resolve(active)) throw new Error(inUse);

  // Check each managed component before creating anything below it.
  for (const parent of [resolve(configDir(), 'profiles'), profileRoot(provider)]) {
    await mkdir(parent, { recursive: true, mode: 0o700 });
    if (!(await lstat(parent)).isDirectory()) throw new Error('Invalid CLI profile directory');
  }
  await mkdir(home, { recursive: true, mode: 0o700 });
  const target = await lstat(home, { bigint: true });
  if (!target.isDirectory()) throw new Error('Invalid CLI profile directory');
  // stat follows aliases, including symlinks that became live when the directory was created.
  const current = await stat(active, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (current && current.dev === target.dev && current.ino === target.ino) throw new Error(inUse);
}

const KEYRING_SETTING = 'cli_auth_credentials_store = "keyring"';

async function ensureCodexKeyring(home: string): Promise<void> {
  const config = join(home, 'config.toml');
  try {
    await writeFile(config, KEYRING_SETTING + '\n', { flag: 'wx', mode: 0o600 });
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }

  const invalid = 'Expected a regular Codex config.toml file without symlinks.';
  const file = await open(config, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => {
    throw new Error(invalid);
  });
  try {
    if (!(await file.stat()).isFile()) throw new Error(invalid);
    // Only accept the generated setting before other keys, tables or multiline strings.
    const lines = (await file.readFile('utf8')).split(/\r?\n/).filter((line) => !/^[ \t]*(?:#.*)?$/.test(line));
    const first = lines.shift() ?? '';
    if (!/^[ \t]*cli_auth_credentials_store[ \t]*=[ \t]*"keyring"[ \t]*(?:#.*)?$/.test(first)
      || lines.some((line) => line.includes('cli_auth_credentials_store'))) {
      throw new Error(`Set ${KEYRING_SETTING} once at the top of the Codex profile's config.toml before signing in.`);
    }
  } finally {
    await file.close();
  }
}

/**
 * The login of the account has ended in a profile that `aiu` does not own or that is in use. `aiu` signs in only
 * to its own profiles, and an empty new one would leave the settings and history of this one behind.
 */
export class ProfileLoginEndedError extends Error {
  readonly command: string;

  constructor(home: string | undefined, email: string) {
    const variable = HOME_VARIABLE.claude;
    const prefix = home === currentHome('claude') ? '' : home ? `${variable}=${quoteProfilePath(home)} ` : `env -u ${variable} `;
    const command = `${prefix}claude auth login --email ${quoteShell(email)}`;
    super(`The CLI login has ended. Sign in again with: ${command}`);
    this.command = command;
  }
}

interface ProfileSearch {
  email: string;
  /** Where `aiu` keeps its own profile of the account. */
  home: string;
  /** A profile already signed in to the account. Its path is undefined for the tool's default one. */
  signedIn: { path: string | undefined } | null;
}

async function searchProfiles(account: Account, accounts: Account[], profiles: ProfileDeps): Promise<ProfileSearch> {
  const { provider, label } = account;
  if (provider === 'grok' && process.env.GROK_CLI_CHAT_PROXY_BASE_URL?.trim()) {
    throw new Error('Unset GROK_CLI_CHAT_PROXY_BASE_URL before switching Grok accounts.');
  }
  const email = accountEmail(account);
  if (!email) throw new Error(`No verifiable e-mail for ${accountId(account)}. Add the account with its e-mail as the label.`);
  if (matchingAccounts(accounts, provider, email).length !== 1) {
    throw new Error(`Several ${provider} accounts share that e-mail. Cannot verify which subscription to use.`);
  }
  if (!LABEL_PATTERN.test(label)) throw new Error('Invalid profile label');
  const home = join(profileRoot(provider), label);
  const existing = await lstat(home).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (existing && !existing.isDirectory()) throw new Error('Invalid CLI profile directory');
  const candidates = new Set([originalHome(provider), undefined, ...(existing ? [home] : [])]);
  if (provider === 'claude') for (const path of await claudeHomes(email)) candidates.add(path);
  if (provider === 'grok') for (const path of await grokHomes()) candidates.add(path);

  const current = currentHome(provider);
  let conflict = false;
  const ended: (string | undefined)[] = [];
  for (const path of candidates) {
    if (path === current) continue;
    const status = await profiles.status(provider, path);
    const belongs = status?.email.toLowerCase() === email;
    if (belongs && !status?.ended) return { email, home, signedIn: { path } };
    if (belongs) ended.push(path);
    else if (path === home && status) conflict = true;
  }
  if (conflict) throw new Error('This CLI profile belongs to a different account. Add the account under another label.');
  if (provider === 'claude') {
    const status = await profiles.status(provider, current);
    if (status?.ended && status.email.toLowerCase() === email) throw new ProfileLoginEndedError(current, email);
    if (ended.length && !ended.includes(home)) throw new ProfileLoginEndedError(ended[0], email);
  }
  return { email, home, signedIn: null };
}

/** The profile a switch can use without any login, or null. */
export async function signedInProfile(
  account: Account, accounts: Account[], profiles: ProfileDeps,
): Promise<ProfileSearch['signedIn']> {
  return (await searchProfiles(account, accounts, profiles)).signedIn;
}

export async function findProfile(
  account: Account, accounts: Account[], profiles: ProfileDeps, allowLogin: boolean, print: (message: string) => void,
): Promise<string | undefined> {
  const { provider } = account;
  const { email, home, signedIn } = await searchProfiles(account, accounts, profiles);
  if (signedIn) return signedIn.path;
  if (!allowLogin) throw new Error(`No signed-in profile. Run in a terminal: aiu switch ${accountId(account)}`);
  await prepareLoginHome(provider, home);
  if (provider === 'chatgpt') await ensureCodexKeyring(home);
  print(`Sign in to ${email} in a separate CLI profile. Your current profile stays signed in.`);
  await profiles.login(provider, home, email);
  const status = await profiles.status(provider, home);
  if (status?.ended || status?.email.toLowerCase() !== email) {
    throw new Error('Could not verify the selected login. Current profile unchanged.');
  }
  return home;
}
