import type { AccountAction, pickAccount, PickerData } from './picker.ts';
import { findProfile, ProfileLoginEndedError, signedInProfile, type ProfileDeps } from './profiles.ts';
import { findKind, percentLeft, recommend } from './recommend.ts';
import { formatElapsed, type ColorMode } from './render.ts';
import type { applyHome } from './shell.ts';
import { resolveProviderId, type ToolStatus } from './tools.ts';
import {
  accountId, LABEL_PATTERN, needsLogin, switchesWithoutUsageLogin, type Account, type AccountUsage, type ProviderId,
} from './types.ts';

export interface SwitchDeps {
  profiles: ProfileDeps;
  interactive: boolean;
  pick: typeof pickAccount;
  apply: typeof applyHome;
  now: () => Date;
  color: ColorMode;
  out: (text: string) => void;
  err: (text: string) => void;
}

export const REFRESH_INTERVAL_MS = 60_000;

/**
 * A reload for the open picker asks only for the limits. Which profile is active and the tool versions
 * come from the CLIs themselves, which is too slow to repeat every minute, so those are reused.
 */
export interface Reload {
  signal: AbortSignal;
  /** Unset: ask the CLIs again. */
  active?: Pick<UsageState, 'activeIds' | 'cliLoginEnds'>;
  /** Space was pressed: the user wants newer limits than the timer settles for. */
  manual: boolean;
}

export interface UsageState {
  usages: AccountUsage[];
  activeIds: ReadonlySet<string>;
  /** When the CLI's own login of an active account ends at the latest, where the CLI says so. */
  cliLoginEnds: ReadonlyMap<string, Date>;
  tools: ToolStatus[];
  manualLogins: ReadonlyMap<string, string>;
  /** When each row was fetched. A refresh that fails for a row leaves its older time. */
  fetchedAt: ReadonlyMap<string, Date>;
  /** When the limits were last requested, successfully or not. */
  checkedAt: Date;
  /** Rows that are old because newer limits could not be loaded. */
  failedIds?: ReadonlySet<string>;
}

/** Why some accounts show old limits, in one line. */
export function refreshFailure(failures: string[]): string | undefined {
  const [first] = failures;
  return failures.length > 1 ? `Could not refresh ${failures.length} accounts. ${first}` : first && `Could not refresh ${first}`;
}

export const staleRows = (usages: AccountUsage[]): string[] =>
  usages.flatMap((usage) => usage.status === 'ok' && usage.stale ? [`${accountId(usage.account)}: ${usage.stale}`] : []);

/** Says how old the limits of a row are when newer ones could not be loaded. */
export function staleWarning(usage: AccountUsage, now: Date): string | undefined {
  if (usage.status !== 'ok' || !usage.stale || !usage.fetchedAt) return undefined;
  const age = formatElapsed(now.getTime() - usage.fetchedAt.getTime());
  return `${accountId(usage.account)}: ${usage.stale}. Showing limits from ${age} ago.`;
}

/** When the oldest row on screen was fetched; the time of the last request when there is no row. */
export function oldestFetch({ fetchedAt, checkedAt }: UsageState): Date {
  const times = [...fetchedAt.values()];
  return times.length ? times.reduce((oldest, at) => (at < oldest ? at : oldest)) : checkedAt;
}

/**
 * The state after a refresh. New rows win, except that a row with limits survives an error that does not
 * ask for a login: a network blip neither wipes the numbers nor reshuffles the recommendation.
 * The tools were only checked by the first load, so they stay.
 */
export function mergeRefresh(previous: UsageState, fresh: UsageState): { state: UsageState; failure?: string } {
  const before = new Map(previous.usages.map((usage) => [accountId(usage.account), usage]));
  const failures: string[] = [];
  const failedIds = new Set<string>();
  const fail = (id: string, reason: string) => {
    failedIds.add(id);
    failures.push(`${id}: ${reason}`);
  };
  const fetchedAt = new Map<string, Date>();
  const usages = fresh.usages.map((usage) => {
    const id = accountId(usage.account);
    const old = before.get(id);
    if (usage.status === 'error' && !usage.loginRequired && old?.status === 'ok') {
      fail(id, usage.message);
      fetchedAt.set(id, previous.fetchedAt.get(id) ?? previous.checkedAt);
      return old;
    }
    if (usage.status === 'ok' && usage.stale) fail(id, usage.stale);
    fetchedAt.set(id, fresh.fetchedAt.get(id) ?? fresh.checkedAt);
    return usage;
  });
  const failure = refreshFailure(failures);
  const state = { ...fresh, usages, tools: previous.tools, fetchedAt, failedIds };
  return { state, ...(failure ? { failure } : {}) };
}

function remaining(usage: AccountUsage): string {
  if (usage.status !== 'ok') return '';
  const parts = (['session', 'weekly'] as const).flatMap((kind) => {
    const limit = findKind(usage, kind);
    const left = percentLeft(limit);
    return limit && left !== undefined ? [`${limit.label} ${Math.floor(left)}% left`] : [];
  });
  return parts.length ? `  ·  ${parts.join('  ·  ')}` : '';
}

type Reauthorize = (account: Account) => Promise<{ usage: AccountUsage; cancelled: boolean }>;

/** The logins a picker can start. Each runs after the picker has closed and given the terminal back. */
export interface Logins {
  reauthorize: Reauthorize;
  /** Resolves with the account and a line that says what happened to it. */
  add: (provider: ProviderId) => Promise<{ id: string; notice: string }>;
  /** Services an account can be added for. */
  services: readonly ProviderId[];
}

async function selectAccount(
  deps: SwitchDeps, state: UsageState, { id, action }: AccountAction, mode: 'picker' | 'direct' | 'auto', reauthorize: Reauthorize,
) {
  const allowLogin = mode !== 'auto' && deps.interactive;
  const { activeIds, usages, manualLogins } = state;
  let target = usages.find((usage) => accountId(usage.account) === id);
  if (!target) throw new Error(`No such account: ${id}`);
  const { account } = target;
  const accounts = usages.map((usage) => usage.account);
  const manual = manualLogins.get(id);
  const signedIn = action === 'switch' && needsLogin(target) && !manual && switchesWithoutUsageLogin(target, activeIds.has(id))
    ? await signedInProfile(account, accounts, deps.profiles)
    : null;
  if (signedIn) deps.err(`${id}: no limits until you renew its usage login with R in the picker.`);
  else if (action === 'reauthorize' || needsLogin(target)) {
    if (manual && mode === 'picker') {
      deps.out(`Run this command to sign in again to ${id}.\n  ${manual}`);
      return 'manual';
    }
    if (manual) throw new Error(`Sign in again with: ${manual}`);
    if (!allowLogin) throw new Error(`Login required. Run in a terminal: aiu switch ${id}`);
    const { usage: updated, cancelled } = await reauthorize(account);
    state.usages = usages.map((row) => row === target ? updated : row);
    state.fetchedAt = new Map(state.fetchedAt).set(id, deps.now());
    state.failedIds = new Set([...state.failedIds ?? []].filter((failedId) => failedId !== id));
    if (cancelled) throw new Error('Usage login saved. Action cancelled before switching profiles.');
    target = updated;
    if (action === 'reauthorize') return 'renewed';
  }
  const warning = staleWarning(target, deps.now());
  if (warning) deps.err(warning);
  if (activeIds.has(id)) {
    deps.out(`✓ ${id} is already active${remaining(target)}`);
    return 'active';
  }
  const current = accounts.find((item) => item.provider === account.provider && activeIds.has(accountId(item)));
  const home = signedIn ? signedIn.path : await findProfile(account, accounts, deps.profiles, allowLogin, deps.out);
  if (!deps.apply(account.provider, home, deps.out)) {
    deps.out(`Selected ${id}. The current shell has not changed.`);
    return 'unapplied';
  }
  deps.out(`✓ ${current ? accountId(current) + ' → ' : ''}${id}${remaining(target)}`);
  return 'switched';
}

const SESSION_NOTICE = 'Start a new CLI session in this terminal. Running sessions keep their profile.';

const pickerData = (state: UsageState, failure?: string): PickerData => ({
  usages: state.usages,
  activeIds: state.activeIds,
  cliLoginEnds: state.cliLoginEnds,
  manualLogins: state.manualLogins,
  updatedAt: oldestFetch(state),
  checkedAt: state.checkedAt,
  failed: (state.failedIds?.size ?? 0) > 0,
  ...(failure ? { failure } : {}),
});

/** Runs a step on the normal screen that Ctrl+C cancels instead of ending the program. */
export async function cancellable<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  try {
    return await run(controller.signal);
  } finally {
    process.off('SIGINT', cancel);
  }
}

export async function pickAndSwitch(
  deps: SwitchDeps, state: UsageState, logins: Logins, reload: (context: Reload) => Promise<UsageState>,
): Promise<number> {
  let selectedId: string | undefined;
  let notice: string | undefined;
  const adopt = (fresh: UsageState): string | undefined => {
    const merged = mergeRefresh(state, fresh);
    Object.assign(state, merged.state);
    return merged.failure;
  };
  /** Loads the limits again for the open picker and keeps `state` in step with what it shows. */
  const load = async (signal: AbortSignal, manual = false): Promise<PickerData> => {
    const fresh = await reload({ signal, manual, active: state });
    // The picker closed meanwhile and aborted the requests, so these rows say nothing.
    if (signal.aborted) return pickerData(state);
    return pickerData(state, adopt(fresh));
  };
  while (true) {
    const data = pickerData(state, refreshFailure(staleRows(state.usages)));
    const choice = await deps.pick(data, deps.now(), deps.color, {
      tools: state.tools, selectedId, notice, live: { intervalMs: REFRESH_INTERVAL_MS, now: deps.now, load }, addable: logins.services,
    });
    if (!choice) return 0;
    selectedId = choice.id;
    try {
      if (choice.action === 'add') {
        const added = await logins.add(choice.provider);
        selectedId = added.id;
        notice = added.notice;
        deps.err('Loading limits…');
        await cancellable(async (signal) => {
          // The CLI may already be signed in to the new account, so the active marks are checked too.
          const fresh = await reload({ signal, manual: false });
          // Ctrl+C stops that check as well. Keep the marks and let the picker load the limits at once.
          const { activeIds, cliLoginEnds } = state;
          adopt(signal.aborted ? { ...fresh, activeIds, cliLoginEnds, checkedAt: new Date(0) } : fresh);
        });
        continue;
      }
      const result = await selectAccount(deps, state, choice, 'picker', logins.reauthorize);
      if (result === 'renewed') {
        notice = `✓ Reauthorized ${choice.id}. Limits updated.`;
        continue;
      }
      if (result === 'switched') deps.out(SESSION_NOTICE);
      return result === 'unapplied' ? 1 : 0;
    } catch (error) {
      if (error instanceof ProfileLoginEndedError) {
        deps.out(`The CLI login of ${choice.id} has ended. Run this command to sign in again:\n  ${error.command}`);
        return 0;
      }
      notice = error instanceof Error ? error.message : 'Switch failed';
    }
  }
}

export async function switchCommand(
  deps: SwitchDeps, argument: string | undefined, auto: boolean,
  load: (provider: ProviderId | undefined, includeTools: boolean, reload?: Reload) => Promise<UsageState>,
  logins: Logins,
): Promise<number> {
  const [name, label, ...extra] = argument?.split('/') ?? [];
  const provider = name ? resolveProviderId(name) : undefined;
  if ((argument !== undefined && !provider) || (label !== undefined && !LABEL_PATTERN.test(label)) || extra.length || (auto && label)) {
    deps.err('Usage: aiu switch [claude|codex|chatgpt|grok] [--auto] or aiu switch <provider>/<label>');
    return 2;
  }
  if (!label && !auto && !deps.interactive) {
    deps.err('Interactive switching requires a terminal. Use aiu switch <provider>/<label> or --auto.');
    return 2;
  }
  const state = await load(provider, !label && !auto);
  const { usages } = state;
  if (!auto && !label) {
    const services = logins.services.filter((id) => !provider || id === provider);
    return pickAndSwitch(deps, state, { ...logins, services }, (reload) => load(provider, false, reload));
  }
  if (!usages.length) {
    const login = provider === 'grok' ? 'grok login' : `aiu login ${provider ?? '<provider>'}`;
    deps.err(`No accounts yet. Add one with: ${login}`);
    return 1;
  }
  const targets: string[] = [];
  if (auto) {
    const advice = recommend(usages, deps.now()).providers;
    for (const service of new Set(usages.map((usage) => usage.account.provider))) {
      const entry = advice.find((item) => item.provider === service);
      if (entry?.accountId) targets.push(entry.accountId);
      else {
        deps.out(`${service}: skipped (${!entry || entry.noData ? 'no usage data' : 'limits exhausted'})`);
        // Old limits may be why nothing is usable.
        for (const usage of usages.filter((row) => row.account.provider === service)) {
          const warning = staleWarning(usage, deps.now());
          if (warning) deps.err(warning);
        }
      }
    }
    if (!targets.length) {
      deps.err('No usable recommendation. No accounts changed.');
      return 1;
    }
  } else {
    targets.push(`${provider}/${label}`);
  }

  let failed = false;
  let switched = false;
  for (const id of targets) {
    try {
      const result = await selectAccount(deps, state, { action: 'switch', id }, auto ? 'auto' : 'direct', logins.reauthorize);
      if (result === 'switched') switched = true;
      if (result === 'unapplied') failed = true;
    } catch (error) {
      deps.err(`${id}: ${error instanceof Error ? error.message : 'Switch failed'}`);
      failed = true;
    }
  }
  if (switched) deps.out(SESSION_NOTICE);
  return failed ? 1 : 0;
}
