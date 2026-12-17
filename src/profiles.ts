import { execFile, spawn } from 'node:child_process';
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { codexEmail } from './codexStatus.ts';
import { grokEmail } from './providers/grokCli.ts';
import { asRecord, asString } from './providers/parsing.ts';
import { HOME_VARIABLE } from './shell.ts';
import { configDir } from './store/accounts.ts';
import { accountId, LABEL_PATTERN, type Account, type ProviderId } from './types.ts';

const defaultGrokHome = () => join(homedir(), '.grok');
const profileRoot = (provider: ProviderId) => resolve(configDir(), 'profiles', provider);
const currentHome = (provider: ProviderId) => process.env[HOME_VARIABLE[provider]] || undefined;
const originalHome = (provider: ProviderId) => process.env[`AIU_BASE_${HOME_VARIABLE[provider]}`] || undefined;

export interface ProfileDeps {
  email: (provider: ProviderId, home: string | undefined) => Promise<string | null>;
  login: (provider: ProviderId, home: string, email: string) => Promise<void>;
}

function profileEnv(provider: ProviderId, home?: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if (home) env[HOME_VARIABLE[provider]] = home;
  else delete env[HOME_VARIABLE[provider]];
  delete env.AIU_SWITCH_SHELL;
  return env;
}

/** Only the tool itself handles its credentials. A failed status check leaves the active marker blank. */
async function profileEmail(provider: ProviderId, home?: string): Promise<string | null> {
  const env = profileEnv(provider, home);
  if (provider === 'chatgpt') return codexEmail(env);
  if (provider === 'grok') return grokEmail(home || defaultGrokHome());
  try {
    const { stdout } = await promisify(execFile)('claude', ['auth', 'status', '--json'], { env, timeout: 3000 });
    const status = asRecord(JSON.parse(stdout));
    return status?.loggedIn === true && status.authMethod === 'claude.ai' ? asString(status.email) : null;
  } catch {
    return null;
  }
}

async function nativeLogin(provider: ProviderId, home: string, email: string): Promise<void> {
  const command = provider === 'chatgpt' ? 'codex' : provider;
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

export const nativeProfiles: ProfileDeps = { email: profileEmail, login: nativeLogin };

// A grok.com cookie has no identity. Only an e-mail label can be compared with the native login.
export function accountEmail(account: Account): string | undefined {
  const email = account.identity || account.label;
  return /^[^\s@]+@[^\s@]+$/.test(email) ? email.toLowerCase() : undefined;
}

export function matchingAccounts(accounts: Account[], provider: ProviderId, email: string): Account[] {
  return accounts.filter((account) => account.provider === provider && accountEmail(account) === email.toLowerCase());
}

export async function activeAccounts(accounts: Account[], profiles: ProfileDeps): Promise<Set<string>> {
  const active = new Set<string>();
  const providers = new Set(accounts.map((account) => account.provider));
  await Promise.all([...providers].map(async (provider) => {
    const email = await profiles.email(provider, currentHome(provider)).catch(() => null);
    if (!email) return;
    const matches = matchingAccounts(accounts, provider, email);
    if (matches.length === 1) active.add(accountId(matches[0]!));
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

export async function findProfile(
  account: Account, accounts: Account[], profiles: ProfileDeps, allowLogin: boolean, print: (message: string) => void,
): Promise<string | undefined> {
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

  const signedInAs = async (path?: string) => (await profiles.email(provider, path))?.toLowerCase();
  let conflict = false;
  for (const path of candidates) {
    if (path === currentHome(provider)) continue;
    const identity = await signedInAs(path);
    if (identity === email) return path;
    if (path === home && identity) conflict = true;
  }
  if (conflict) throw new Error('This CLI profile belongs to a different account. Add the account under another label.');
  if (!allowLogin) throw new Error(`No signed-in profile. Run in a terminal: aiu switch ${accountId(account)}`);
  if (home === currentHome(provider)) throw new Error('Sign in again in the current CLI profile before switching.');
  await mkdir(home, { recursive: true, mode: 0o700 });
  if (provider === 'chatgpt') {
    const config = join(home, 'config.toml');
    await writeFile(config, 'cli_auth_credentials_store = "keyring"\n', { flag: 'wx', mode: 0o600 }).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
      if (!/^cli_auth_credentials_store\s*=\s*"keyring"\s*$/m.test(await readFile(config, 'utf8'))) {
        throw new Error('Set cli_auth_credentials_store = "keyring" in the Codex profile before signing in.');
      }
    });
  }
  print(`Sign in to ${email} in a separate CLI profile. Your current profile stays signed in.`);
  await profiles.login(provider, home, email);
  if (await signedInAs(home) !== email) throw new Error('Could not verify the selected login. Current profile unchanged.');
  return home;
}
