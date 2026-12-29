#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { collectUsage, lockName, loginHint } from './collect.ts';
import { collectGrokCliUsage, mergeGrokCliUsage } from './providers/grokCli.ts';
import { withFileLock } from './lock.ts';
import { pickAccount } from './picker.ts';
import { accountEmail, activeAccounts, grokHomes, matchingAccounts, nativeProfiles } from './profiles.ts';
import { providers as defaultProviders } from './providers/index.ts';
import { colorMode, PROVIDER_NAMES, renderJson, renderOverview, renderTools, renderUpdateOutcome } from './render.ts';
import { fileUsageCache, type UsageCache } from './usageCache.ts';
import { applyHome, quoteProfilePath, SHELL_INIT } from './shell.ts';
import { listAccounts, removeAccount, upsertAccount } from './store/accounts.ts';
import { deleteCredentials, loadCredentials, saveCredentials } from './store/credentials.ts';
import { cancellable, pickAndSwitch, staleWarning, switchCommand, type Logins, type Reload, type SwitchDeps, type UsageState } from './switch.ts';
import { defaultToolDeps, inspectTools, resolveToolId, TOOL_IDS, updateTool, type ToolDeps, type ToolId } from './tools.ts';
import { accountId, LABEL_PATTERN, type Account, type AccountUsage, type LoginIO, type LoginResult, type Provider, type ProviderId } from './types.ts';

// Only providers that are implemented.
const SUPPORTED_PROVIDERS = Object.keys(defaultProviders).join('|');
const FETCH_TIMEOUT_MS = 10_000;
const REFRESH_TIMEOUT_MS = 30_000;
/** Space asks for limits at most this old, so several pickers cannot flood a provider with it. */
const MANUAL_MAX_AGE_MS = 10_000;
const INVALID_LABEL =
  'Invalid label: use up to 64 lowercase letters, digits or "-_.@+" (e.g. "personal" or an e-mail), starting with a letter or digit.';

const USAGE = `Usage:
  aiu                              Open the account picker in a terminal
  aiu -p, aiu --print              Print usage and tool versions, then exit
  aiu --json                       Print machine-readable usage and versions
  aiu -h, aiu --help               Show this help

Picker
  ↑ / ↓        Move between accounts     ✓ Active   ★ Recommended
  Enter        Switch profiles, renewing an expired usage login if possible
  R            Renew the selected usage login without switching
  A            Add an account; Esc goes back from the choice of service
  Space        Load the limits again now
  Q / Esc      Quit without switching
  The picker loads the limits again every minute.
  Runs share the loaded limits, so several of them do not add requests.
  Redirecting input or output makes plain aiu behave like aiu --print.

Switch CLI profiles
  eval "$(aiu shell)"              Enable switching in this zsh or bash session
  pnpm run setup:shell             Set up future terminals from the aiu clone
  aiu switch [${TOOL_IDS.join('|')}]   Pick across all services or filter by CLI
  aiu switch <provider>/<label>    Select a profile directly
  aiu switch [provider] --auto     Use signed-in recommendations without prompts
  For Codex, switch accepts codex or chatgpt. Start a new CLI session
  in this terminal after switching. Running sessions keep their profile.

Usage accounts
  aiu login <${SUPPORTED_PROVIDERS}> [--name <label>]
  aiu accounts                     List stored accounts
  aiu remove <provider>/<label>    Forget a usage login and keep its CLI profile
  Labels default to the login e-mail. A grok.com cookie requires --name.
  Run grok login for Grok CLI. Press Enter on an expired Grok row to see
  the full login command for that profile.

Updates
  aiu update [${TOOL_IDS.join('|')}]...  Update named tools or all installed tools`;

export interface CliDeps extends SwitchDeps {
  columns?: number;
  providers: Partial<Record<ProviderId, Provider<unknown>>>;
  listAccounts: () => Promise<Account[]>;
  upsertAccount: (account: Account) => Promise<void>;
  removeAccount: (id: string) => Promise<boolean>;
  loadCredentials: (id: string) => Promise<unknown | null>;
  saveCredentials: (id: string, credentials: unknown) => Promise<void>;
  deleteCredentials: (id: string) => Promise<void>;
  io: LoginIO;
  lock: typeof withFileLock;
  /** Shares loaded limits between runs. */
  usageCache?: UsageCache;
  tools: ToolDeps;
  grokHomes: typeof grokHomes;
  grokCli: (home: string, signal?: AbortSignal) => Promise<AccountUsage | null>;
}

const terminalIO: LoginIO = {
  print: (message) => process.stderr.write(`${message}\n`),
  async prompt(question, options) {
    // Drop readline's echo for authorization codes and cookies.
    const muted = new Writable({ write: (_chunk, _encoding, done) => done() });
    const output = options?.secret ? muted : process.stderr;
    if (options?.secret) process.stderr.write(question);
    const readline = createInterface({ input: process.stdin, output, terminal: Boolean(process.stdin.isTTY) });
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const signal = this.signal ? AbortSignal.any([controller.signal, this.signal]) : controller.signal;
    readline.once('SIGINT', cancel).once('close', cancel);
    try {
      return await readline.question(options?.secret ? '' : question, { signal });
    } finally {
      readline.close();
      if (options?.secret) process.stderr.write('\n');
    }
  },
  openUrl: (url) =>
    new Promise((resolve) => {
      // Opening the browser is best effort; the URL is also printed.
      execFile('open', [url], () => resolve());
    }),
};

const defaultDeps = (): CliDeps => ({
  providers: defaultProviders,
  listAccounts,
  upsertAccount,
  removeAccount,
  loadCredentials,
  saveCredentials,
  deleteCredentials,
  io: terminalIO,
  out: (text) => process.stdout.write(`${text}\n`),
  err: (text) => process.stderr.write(`${text}\n`),
  now: () => new Date(),
  color: colorMode(process.stdout, process.env),
  columns: process.stdout.isTTY ? process.stdout.columns : undefined,
  lock: withFileLock,
  usageCache: fileUsageCache,
  tools: defaultToolDeps(),
  profiles: nativeProfiles,
  interactive: !!(process.stdin.isTTY && process.stdout.isTTY),
  pick: pickAccount,
  apply: applyHome,
  grokHomes,
  grokCli: (home, signal) =>
    collectGrokCliUsage({
      home,
      fetch: (input, init) => fetch(input, init),
      timeoutMs: FETCH_TIMEOUT_MS,
      signal,
    }),
});

async function loadUsage(deps: CliDeps, provider?: ProviderId, includeTools = true, reload?: Reload): Promise<UsageState> {
  const tool = provider === 'chatgpt' ? 'codex' : provider;
  const versions = includeTools ? inspectTools(deps.tools, { only: tool ? [tool] : undefined }).catch(() => []) : [];
  const accounts = (await deps.listAccounts()).filter((account) => !provider || account.provider === provider);
  const homes = !provider || provider === 'grok' ? await deps.grokHomes().catch(() => []) : [];
  const withProfile = accounts.filter((account) => account.provider !== 'grok');
  const [stored, grok, activeIds, tools] = await Promise.all([
    collectUsage(accounts, {
      providers: deps.providers,
      loadCredentials: deps.loadCredentials,
      saveCredentials: deps.saveCredentials,
      now: deps.now,
      timeoutMs: FETCH_TIMEOUT_MS,
      refreshTimeoutMs: REFRESH_TIMEOUT_MS,
      lock: deps.lock,
      signal: reload?.signal,
      cache: deps.usageCache,
      ...(reload?.manual ? { maxAgeMs: MANUAL_MAX_AGE_MS } : {}),
    }),
    Promise.all(homes.map(async (home, index): Promise<AccountUsage | null> => {
      try {
        const row = await deps.grokCli(home, reload?.signal);
        // Only the first profile is active. A bare grok login would replace that profile's login.
        if (index > 0 && row?.status === 'error' && row.loginRequired) {
          return { ...row, hint: `GROK_HOME=${quoteProfilePath(home)} grok login` };
        }
        return row;
      } catch (error) {
        return {
          account: { provider: 'grok', label: 'cli' },
          status: 'error',
          message: error instanceof Error ? error.message : String(error),
        };
      }
    })),
    reload?.activeIds
      ? new Set(withProfile.map(accountId).filter((id) => reload.activeIds?.has(id)))
      : activeAccounts(withProfile, deps.profiles),
    versions,
  ]);
  const usages = grok.reduce(mergeGrokCliUsage, stored);
  if (grok[0]?.account.identity) activeIds.add(accountId(grok[0].account));
  const manualLogins = new Map<string, string>();
  for (const account of accounts) {
    const email = accountEmail(account);
    if (!deps.providers[account.provider]?.reportsIdentity || !email || matchingAccounts(accounts, account.provider, email).length !== 1) {
      manualLogins.set(accountId(account), loginHint(account));
    }
  }
  // An explicitly stored grok.com cookie takes precedence over a CLI row with the same id.
  for (const row of grok) {
    if (!row || manualLogins.has(accountId(row.account))) continue;
    manualLogins.set(accountId(row.account), row.status === 'error' && row.hint ? row.hint : 'grok login');
  }
  const at = deps.now();
  const failedIds = new Set(usages.filter((usage) => usage.status === 'ok' && usage.stale).map((usage) => accountId(usage.account)));
  const fetchedAt = new Map(usages.map((usage) =>
    [accountId(usage.account), (usage.status === 'ok' && usage.fetchedAt) || at]));
  return { usages, activeIds, tools, manualLogins, fetchedAt, checkedAt: at, failedIds };
}

async function showUsage(deps: CliDeps, json: boolean, print: boolean): Promise<number> {
  const state = await loadUsage(deps);
  const { usages, activeIds, tools } = state;
  const now = deps.now();
  if (json) {
    deps.out(renderJson(usages, now, tools, activeIds));
    return 0;
  }
  if (deps.interactive && !print) {
    return pickAndSwitch(deps, state, logins(deps), (reload) => loadUsage(deps, undefined, false, reload));
  }
  if (usages.length === 0) {
    deps.out(`No accounts yet. Add one with: aiu login <${SUPPORTED_PROVIDERS}> [--name <label>]`);
    const toolsSection = renderTools(tools, { color: deps.color, width: deps.columns });
    if (toolsSection) deps.out(`\n${toolsSection}`);
    return 0;
  }
  deps.out(renderOverview(usages, now, { color: deps.color, width: deps.columns, tools, activeIds }));
  for (const usage of usages) {
    const warning = staleWarning(usage, now);
    if (warning) deps.err(warning);
  }
  return 0;
}

/** Updates the named tools, or every installed one, one after another with each tool's own `update`. */
async function updateCommand(deps: CliDeps, names: string[]): Promise<number> {
  const unknown = names.find((name) => resolveToolId(name) === undefined);
  if (unknown !== undefined) {
    deps.err(`Unknown tool: ${unknown}. Use one of: ${TOOL_IDS.join(', ')}`);
    return 2;
  }
  const named = new Set(names.map((name) => resolveToolId(name) as ToolId));
  const ids = TOOL_IDS.filter((id) => named.size === 0 || named.has(id));
  let shown = 0;
  let failed = false;
  for (const id of ids) {
    const outcome = await updateTool(id, deps.tools);
    // Without names every installed tool is meant, so a missing one is not worth a line.
    if (outcome.status === 'missing' && named.size === 0) continue;
    if (outcome.status === 'missing' || outcome.status === 'failed') failed = true;
    deps.out(renderUpdateOutcome(outcome, { color: deps.color }));
    shown += 1;
  }
  if (shown === 0) deps.out('No tools installed.');
  return failed ? 1 : 0;
}

/**
 * The label for a login without --name: the known account with the same e-mail (a re-login),
 * otherwise the e-mail itself, lowercased like every label.
 */
function labelFromIdentity(
  providerId: ProviderId,
  identity: string | undefined,
  accounts: Account[],
): { label: string } | { error: string } {
  if (!identity) return { error: `${providerId} did not report the account e-mail` };
  const email = identity.toLowerCase();
  const known = accounts.filter(
    (account) => account.provider === providerId && account.identity?.toLowerCase() === email,
  );
  if (known.length > 1) {
    return { error: `Several ${providerId} accounts use ${identity} (${known.map((account) => account.label).join(', ')})` };
  }
  if (known[0]) return { label: known[0].label };
  if (!LABEL_PATTERN.test(email)) return { error: `The e-mail ${identity} cannot be used as a label` };
  return { label: email };
}

/** Stores a login and lists its account. Resolves to true when the account was not known yet. */
async function saveLogin(deps: CliDeps, { provider, label }: Account, result: LoginResult<unknown>): Promise<boolean> {
  const account: Account = { provider, label, ...(result.identity ? { identity: result.identity } : {}) };
  const id = accountId(account);
  const isNew = !(await deps.listAccounts()).some((existing) => accountId(existing) === id);
  await deps.lock(lockName(id), async () => {
    await deps.saveCredentials(id, result.credentials);
    await deps.usageCache?.remove(id);
  });
  try {
    await deps.upsertAccount(account);
  } catch (error) {
    // Do not leave a secret behind that no account entry points to.
    if (isNew) await deps.deleteCredentials(id).catch(() => undefined);
    throw error;
  }
  return isNew;
}

async function login(deps: CliDeps, providerName: string | undefined, name: string | undefined): Promise<number> {
  const supported = Object.keys(deps.providers);
  const provider = providerName && supported.includes(providerName) ? deps.providers[providerName as ProviderId] : undefined;
  if (!provider) {
    deps.err(`Unknown provider: ${providerName ?? '(none)'}. Use one of: ${supported.join(', ')}`);
    return 2;
  }
  if (name !== undefined && !LABEL_PATTERN.test(name)) {
    deps.err(INVALID_LABEL);
    return 2;
  }
  // Fail before the login prompts when the label could not be derived afterwards.
  if (name === undefined && !provider.reportsIdentity) {
    deps.err(`${provider.id} does not report the account e-mail; pass --name <label>.`);
    return 2;
  }
  const result = await provider.login(deps.io);
  const derived = name === undefined
    ? labelFromIdentity(provider.id, result.identity, await deps.listAccounts())
    : { label: name };
  if ('error' in derived) {
    deps.err(`${derived.error}; pass --name <label>.`);
    return 2;
  }
  // Only an explicit --name may replace another login.
  const conflict = name === undefined ? await labelConflict(deps, provider, derived.label, result) : undefined;
  if (conflict) {
    deps.err(`You signed in as ${result.identity}, but ${conflict}; pass --name <label>.`);
    return 2;
  }
  const account: Account = { provider: provider.id, label: derived.label };
  const isNew = await saveLogin(deps, account, result);
  deps.out(`${isNew ? 'Added' : 'Logged in again to'} ${accountId(account)}${result.identity ? ` (${result.identity})` : ''}`);
  return 0;
}

const LABEL_QUESTION = 'Label for this account, e.g. its e-mail: ';
/** For a login whose e-mail is taken or cannot be a label. */
const OTHER_LABEL_QUESTION = 'New label for this account, e.g. team: ';
const SHARED_EMAIL = 'aiu shows the limits of accounts that share an e-mail, but cannot switch to them.';

/** Asks until the label is valid and free to use. An empty answer takes the fallback. */
async function askLabel(
  io: LoginIO, question: string, conflict: (label: string) => Promise<string | undefined>, fallback = '',
): Promise<string> {
  while (true) {
    const label = (await io.prompt(question)).trim().toLowerCase() || fallback;
    if (!LABEL_PATTERN.test(label)) {
      io.print(INVALID_LABEL);
      continue;
    }
    const problem = await conflict(label);
    if (!problem) return label;
    io.print(`${problem}. Choose another label.`);
  }
}

/** Why saving the login under this label would overwrite something else. */
async function labelConflict(
  deps: CliDeps, provider: Provider<unknown>, label: string, result?: LoginResult<unknown>,
): Promise<string | undefined> {
  const id = accountId({ provider: provider.id, label });
  const existing = (await deps.listAccounts()).find((account) => accountId(account) === id);
  if (!existing) return undefined;
  if (!result?.identity) return `${id} already exists`;
  const owner = accountEmail(existing);
  if (owner !== result.identity.toLowerCase()) return `${id} already exists${owner ? ` for ${owner}` : ''}`;
  if (!provider.sameSubscription) return undefined;
  const previous = await deps.loadCredentials(id);
  if (previous === null || provider.sameSubscription(previous, result.credentials)) return undefined;
  return `${id} is a different subscription with the same e-mail`;
}

/** The e-mail of the login, unless that account is already here: then the user decides what to do. */
async function labelForLogin(
  deps: CliDeps, io: LoginIO, provider: Provider<unknown>, result: LoginResult<unknown>,
): Promise<string> {
  const email = result.identity?.toLowerCase();
  const conflict = (label: string) => labelConflict(deps, provider, label, result);
  const known = email ? matchingAccounts(await deps.listAccounts(), provider.id, email) : [];
  const [first] = known;
  if (first && known.length === 1) {
    const id = accountId(first);
    const problem = await conflict(first.label);
    if (problem) {
      io.print(`You signed in as ${email}. ${problem}. Choose another label.`);
      io.print(SHARED_EMAIL);
      return askLabel(io, OTHER_LABEL_QUESTION, conflict);
    }
    io.print(`You signed in as ${email}, which is already added as ${id}.`);
    io.print('To add a different account, press Ctrl+C and switch accounts in the browser first.');
    io.print(SHARED_EMAIL);
    return askLabel(io, `Press Enter to renew ${id}, or type a label to add this login as another account: `, conflict, first.label);
  }
  if (first) {
    io.print(`Several ${provider.id} accounts use ${email} (${known.map((account) => account.label).join(', ')}).`);
    return askLabel(io, 'Type one of these labels to renew it, or a new label to add another account: ', conflict);
  }
  if (email && LABEL_PATTERN.test(email) && !(await conflict(email))) return email;
  return askLabel(io, email ? OTHER_LABEL_QUESTION : LABEL_QUESTION, conflict);
}

/** Adds an account from the picker: like `aiu login`, but it asks where that command needs --name. */
async function addAccount(deps: CliDeps, providerId: ProviderId): Promise<{ id: string; notice: string }> {
  const provider = deps.providers[providerId];
  if (!provider) throw new Error(`Unknown provider: ${providerId}`);
  return cancellable(async (signal) => {
    const failure = () => new Error('Login failed or cancelled. No account added.');
    /** A step the user can fail or cancel. The provider's reason stays out of the notice, as in `reauthorize`. */
    const attempt = async <T>(step: Promise<T>): Promise<T> => {
      const done = await step.then((value) => ({ value }), () => null);
      if (!done || signal.aborted) throw failure();
      return done.value;
    };
    const terminal: LoginIO = { ...deps.io, signal };
    const io: LoginIO = { ...terminal, prompt: (question, options) => attempt(terminal.prompt(question, options)) };
    const signIn = async () => {
      io.print(`Add a ${PROVIDER_NAMES[providerId]} account. Press Ctrl+C to cancel.`);
      if (provider.reportsIdentity) {
        const result = await attempt(provider.login(terminal));
        return { result, label: await labelForLogin(deps, io, provider, result) };
      }
      if (providerId === 'grok') {
        io.print('The Grok CLI account shows up by itself after grok login. This adds a grok.com session.');
      }
      const label = await askLabel(io, LABEL_QUESTION, (candidate) => labelConflict(deps, provider, candidate));
      return { label, result: await attempt(provider.login(terminal)) };
    };
    const { label, result } = await signIn();
    if (signal.aborted) throw failure();
    const account: Account = { provider: providerId, label };
    const id = accountId(account);
    const isNew = await saveLogin(deps, account, result);
    return { id, notice: isNew ? `✓ Added ${id}.` : `✓ Renewed the login of ${id}.` };
  });
}

/** Replace only the selected usage login, after checking the new identity and limits. */
async function reauthorize(deps: CliDeps, account: Account) {
  const provider = deps.providers[account.provider];
  const id = accountId(account);
  const email = accountEmail(account);
  if (!provider?.reportsIdentity || !email) throw new Error('Cannot verify the account e-mail.');
  return cancellable(async (signal) => {
    deps.io.print(`Reauthorize ${id} as ${email}. Press Ctrl+C to cancel.`);
    const result = await provider.login({ ...deps.io, signal }).catch(() => {
      throw new Error('Login failed or cancelled. Saved login unchanged.');
    });
    signal.throwIfAborted();
    if (result.identity?.toLowerCase() !== email) {
      throw new Error(`Login did not match ${email}. Saved login unchanged.`);
    }
    const snapshot = await provider.fetchUsage(
      result.credentials, AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
    ).catch(() => {
      throw new Error('Could not verify the new login. Saved login unchanged.');
    });
    // Do not hold the refresh lock while waiting for the browser.
    await deps.lock(lockName(id), async () => {
      const matches = matchingAccounts(await deps.listAccounts(), account.provider, email);
      if (matches.length !== 1 || accountId(matches[0]!) !== id) throw new Error('Account changed while signing in. Reopen aiu.');
      if (provider.sameSubscription) {
        const previous = await deps.loadCredentials(id);
        if (previous !== null && !provider.sameSubscription(previous, result.credentials)) {
          throw new Error('Different subscription. Saved login unchanged.');
        }
      }
      signal.throwIfAborted();
      await deps.saveCredentials(id, result.credentials).catch(() => {
        throw new Error('Could not save the new login to Keychain.');
      });
      await deps.usageCache?.remove(id);
    });
    // A completed Keychain write cannot be cancelled. Keep its limits, but stop before switching.
    return { usage: { account, status: 'ok' as const, ...snapshot }, cancelled: signal.aborted };
  });
}

const logins = (deps: CliDeps): Logins => ({
  reauthorize: (account) => reauthorize(deps, account),
  add: (provider) => addAccount(deps, provider),
  services: Object.keys(deps.providers) as ProviderId[],
});

async function listCommand(deps: CliDeps): Promise<number> {
  const accounts = await deps.listAccounts();
  if (accounts.length === 0) deps.out('No accounts yet.');
  accounts.forEach((account) => deps.out(`${accountId(account)}  ${account.identity ?? ''}`.trimEnd()));
  return 0;
}

async function removeCommand(deps: CliDeps, id: string | undefined): Promise<number> {
  if (!id) {
    deps.err(USAGE);
    return 2;
  }
  const accounts = await deps.listAccounts();
  if (!accounts.some((account) => accountId(account) === id)) {
    deps.err(`No such account: ${id}`);
    return 1;
  }
  // Credentials first: if the Keychain refuses, the account stays listed and `remove` can be retried.
  // Under the account lock, so an in-flight token refresh cannot write the secret back.
  await deps.lock(lockName(id), async () => {
    await deps.deleteCredentials(id);
    await deps.usageCache?.remove(id);
  });
  await deps.removeAccount(id);
  deps.out(`Removed ${id}`);
  return 0;
}

export async function main(argv: string[], overrides: Partial<CliDeps> = {}): Promise<number> {
  const deps: CliDeps = { ...defaultDeps(), ...overrides };
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        json: { type: 'boolean' },
        print: { type: 'boolean', short: 'p' },
        auto: { type: 'boolean' },
        name: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    deps.err(`${(error as Error).message}\n\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help) {
    deps.out(USAGE);
    return 0;
  }

  const [command, argument, ...extra] = positionals;
  if ((values.print && (command !== undefined || values.json)) ||
    (command === undefined && values.name !== undefined) ||
    (values.auto && command !== 'switch') ||
    (command === 'switch' && (values.json || values.name !== undefined)) ||
    (command === 'shell' && (argument !== undefined || values.json || values.name !== undefined))) {
    deps.err(USAGE);
    return 2;
  }
  if (command === 'update') {
    try {
      return await updateCommand(deps, argument === undefined ? [] : [argument, ...extra]);
    } catch (error) {
      deps.err(`Error: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }
  if (extra.length > 0) {
    deps.err(`Unexpected argument: ${extra.join(' ')}\n\n${USAGE}`);
    return 2;
  }
  try {
    switch (command) {
      case undefined:
        return await showUsage(deps, !!values.json, !!values.print);
      case 'login':
        return await login(deps, argument, values.name);
      case 'accounts':
        return await listCommand(deps);
      case 'shell':
        deps.out(SHELL_INIT);
        return 0;
      case 'switch':
        return await switchCommand(
          deps, argument, !!values.auto,
          (provider, includeTools, reload) => loadUsage(deps, provider, includeTools, reload),
          logins(deps),
        );
      case 'remove':
        return await removeCommand(deps, argument);
      default:
        deps.err(`Unknown command: ${command}\n\n${USAGE}`);
        return 2;
    }
  } catch (error) {
    deps.err(`Error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
