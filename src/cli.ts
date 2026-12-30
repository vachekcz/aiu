#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { collectUsage, FETCH_TIMEOUT_MS, lockName, loginHint } from './collect.ts';
import { collectGrokCliUsage, mergeGrokCliUsage } from './providers/grokCli.ts';
import { withFileLock } from './lock.ts';
import { loginCommand, logins, type LoginDeps } from './logins.ts';
import { pickAccount } from './picker.ts';
import { accountEmail, activeAccounts, grokHomes, matchingAccounts, nativeProfiles, type ProfileDeps } from './profiles.ts';
import { providers as defaultProviders } from './providers/index.ts';
import { colorMode, renderJson, renderOverview, renderTools, renderUpdateOutcome } from './render.ts';
import { fileUsageCache } from './usageCache.ts';
import { applyHome, quoteProfilePath, SHELL_INIT } from './shell.ts';
import { listAccounts, removeAccount, upsertAccount } from './store/accounts.ts';
import { deleteCredentials, loadCredentials, saveCredentials } from './store/credentials.ts';
import { pickAndSwitch, staleWarning, switchCommand, type Reload, type SwitchDeps, type UsageState } from './switch.ts';
import { defaultToolDeps, inspectTools, resolveToolId, TOOL_IDS, TOOL_OF, updateTool, type ToolDeps, type ToolId } from './tools.ts';
import { accountId, type Account, type AccountUsage, type LoginIO, type ProviderId } from './types.ts';

// Only providers that are implemented.
const SUPPORTED_PROVIDERS = Object.keys(defaultProviders).join('|');
const REFRESH_TIMEOUT_MS = 30_000;
/** Space asks for limits at most this old, so several pickers cannot flood a provider with it. */
const MANUAL_MAX_AGE_MS = 10_000;

const USAGE = `Usage:
  aiu                              Open the account picker in a terminal
  aiu -p, aiu --print              Print usage and tool versions, then exit
  aiu --json                       Print machine-readable usage and versions
  aiu -h, aiu --help               Show this help

Picker
  ↑ / ↓        Move between accounts     ✓ Active   ★ Recommended
  Enter        Switch profiles, renewing an expired usage login when needed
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

export interface CliDeps extends SwitchDeps, LoginDeps {
  columns?: number;
  removeAccount: (id: string) => Promise<boolean>;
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
  copy: (text) =>
    new Promise((resolve) => {
      const { stdin } = execFile('pbcopy', (error) => resolve(!error));
      stdin?.on('error', () => undefined).end(text);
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

/** Which accounts are active and when their CLI logins end. With `known`, no CLI is asked. */
async function activeLogins(accounts: Account[], profiles: ProfileDeps, known: Reload['active']) {
  if (known) {
    const activeIds = new Set(accounts.map(accountId).filter((id) => known.activeIds.has(id)));
    return { activeIds, cliLoginEnds: known.cliLoginEnds };
  }
  const active = await activeAccounts(accounts, profiles);
  const ends = [...active].flatMap(([id, { endsAt }]) => (endsAt ? [[id, endsAt] as const] : []));
  return { activeIds: new Set(active.keys()), cliLoginEnds: new Map(ends) };
}

async function loadUsage(deps: CliDeps, provider?: ProviderId, includeTools = true, reload?: Reload): Promise<UsageState> {
  const versions = includeTools ? inspectTools(deps.tools, { only: provider ? [TOOL_OF[provider]] : undefined }).catch(() => []) : [];
  const accounts = (await deps.listAccounts()).filter((account) => !provider || account.provider === provider);
  const homes = !provider || provider === 'grok' ? await deps.grokHomes().catch(() => []) : [];
  const withProfile = accounts.filter((account) => account.provider !== 'grok');
  const [stored, grok, { activeIds, cliLoginEnds }, tools] = await Promise.all([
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
    activeLogins(withProfile, deps.profiles, reload?.active),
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
  return { usages, activeIds, cliLoginEnds, tools, manualLogins, fetchedAt, checkedAt: at, failedIds };
}

async function showUsage(deps: CliDeps, json: boolean, print: boolean): Promise<number> {
  const state = await loadUsage(deps);
  const { usages, activeIds, cliLoginEnds, tools } = state;
  const now = deps.now();
  if (json) {
    deps.out(renderJson(usages, now, tools, activeIds, cliLoginEnds));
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
  deps.out(renderOverview(usages, now, { color: deps.color, width: deps.columns, tools, activeIds, cliLoginEnds }));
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
        return await loginCommand(deps, argument, values.name);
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
