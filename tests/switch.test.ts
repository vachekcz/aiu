import { describe, expect, it } from 'vitest';
import { mergeRefresh, oldestFetch, type UsageState } from '../src/switch.ts';
import { accountId, type AccountUsage } from '../src/types.ts';
import { usageBuilders } from './helpers/usage.ts';

const LOADED = new Date('2026-11-18T22:00:00Z');
const LATER = new Date('2026-11-18T22:01:00Z');
const { ok, failed, week } = usageBuilders(LOADED);
const expired = (label: string) => ({ ...failed('claude', label, 'Login expired', `aiu login claude --name ${label}`), loginRequired: true as const });

/** A state whose rows were all fetched at `at`. */
function state(usages: AccountUsage[], at: Date, overrides: Partial<UsageState> = {}): UsageState {
  return {
    usages,
    activeIds: new Set(),
    cliLoginEnds: new Map(),
    tools: [],
    manualLogins: new Map(),
    fetchedAt: new Map(usages.map((usage) => [accountId(usage.account), at])),
    checkedAt: at,
    ...overrides,
  };
}

describe('mergeRefresh', () => {
  it('takes the new limits and their time', () => {
    const fresh = state([ok('claude', 'work', [week(55, 24)])], LATER);
    const { state: merged, failure } = mergeRefresh(state([ok('claude', 'work', [week(30, 24)])], LOADED), fresh);
    expect(merged.usages).toEqual(fresh.usages);
    expect(merged.fetchedAt.get('claude/work')).toBe(LATER);
    expect(merged.checkedAt).toBe(LATER);
    expect(failure).toBeUndefined();
  });

  it('keeps the last good limits of an account whose request failed', () => {
    const previous = state([ok('claude', 'work', [week(30, 24)]), ok('chatgpt', 'pro', [week(10, 24)])], LOADED);
    const fresh = state([failed('claude', 'work', 'Timed out'), ok('chatgpt', 'pro', [week(12, 24)])], LATER);
    const { state: merged, failure } = mergeRefresh(previous, fresh);
    expect(merged.usages).toEqual([previous.usages[0], fresh.usages[1]]);
    expect(merged.fetchedAt).toEqual(new Map([['claude/work', LOADED], ['chatgpt/pro', LATER]]));
    expect(merged.checkedAt).toBe(LATER);
    expect(failure).toBe('Could not refresh claude/work: Timed out');
    expect(oldestFetch(merged)).toBe(LOADED);
  });

  it('reports limits that another run could not renew as a failed refresh', () => {
    const row = { ...ok('claude', 'work', [week(30, 24)]), fetchedAt: LOADED, stale: 'Claude usage HTTP 429' };
    const fresh = state([row], LATER, { fetchedAt: new Map([['claude/work', LOADED]]) });
    const { state: merged, failure } = mergeRefresh(state([row], LOADED), fresh);
    expect(failure).toBe('Could not refresh claude/work: Claude usage HTTP 429');
    expect(merged.failedIds).toEqual(new Set(['claude/work']));
    expect(merged.fetchedAt.get('claude/work')).toBe(LOADED);
  });

  it('does not call younger shared limits a failed refresh', () => {
    const fresh = state([ok('claude', 'work', [week(30, 24)])], LATER, { fetchedAt: new Map([['claude/work', LOADED]]) });
    expect(mergeRefresh(state([ok('claude', 'work', [week(30, 24)])], LOADED), fresh).state.failedIds).toEqual(new Set());
  });

  it('counts the accounts when several requests failed', () => {
    const previous = state([ok('claude', 'work', [week(30, 24)]), ok('chatgpt', 'pro', [week(10, 24)])], LOADED);
    const fresh = state([failed('claude', 'work', 'Timed out'), failed('chatgpt', 'pro', 'Unavailable (blocked)')], LATER);
    expect(mergeRefresh(previous, fresh).failure).toBe('Could not refresh 2 accounts. claude/work: Timed out');
  });

  it('shows an expired login instead of the old limits', () => {
    const fresh = state([expired('work')], LATER);
    const { state: merged, failure } = mergeRefresh(state([ok('claude', 'work', [week(30, 24)])], LOADED), fresh);
    expect(merged.usages).toEqual(fresh.usages);
    expect(merged.fetchedAt.get('claude/work')).toBe(LATER);
    expect(failure).toBeUndefined();
  });

  it.each([
    ['another error', failed('claude', 'work', 'Claude usage HTTP 500')],
    ['limits', ok('claude', 'work', [week(30, 24)])],
  ])('replaces an error row with %s', (_name, row) => {
    const fresh = state([row], LATER);
    const { state: merged, failure } = mergeRefresh(state([failed('claude', 'work', 'Timed out')], LOADED), fresh);
    expect(merged.usages).toEqual([row]);
    expect(merged.fetchedAt.get('claude/work')).toBe(LATER);
    expect(failure).toBeUndefined();
  });

  it('follows the new list of accounts and its order', () => {
    const previous = state([ok('claude', 'gone', [week(30, 24)]), ok('claude', 'work', [week(30, 24)])], LOADED);
    const fresh = state([ok('grok', 'new', [week(5, 24)]), failed('claude', 'work', 'Timed out')], LATER);
    const { state: merged } = mergeRefresh(previous, fresh);
    expect(merged.usages.map((usage) => accountId(usage.account))).toEqual(['grok/new', 'claude/work']);
    expect([...merged.fetchedAt.keys()]).toEqual(['grok/new', 'claude/work']);
  });

  it('keeps the tools of the first load and takes the rest from the refresh', () => {
    const tools = [{ id: 'claude' as const, installed: '2.1.330', latest: null, updateAvailable: false }];
    const previous = state([ok('claude', 'work', [week(30, 24)])], LOADED, { tools });
    const fresh = state([ok('claude', 'work', [week(30, 24)])], LATER, {
      activeIds: new Set(['claude/work']), manualLogins: new Map([['claude/work', 'aiu login claude --name work']]),
    });
    const { state: merged } = mergeRefresh(previous, fresh);
    expect(merged.tools).toBe(tools);
    expect(merged.activeIds).toBe(fresh.activeIds);
    expect(merged.manualLogins).toBe(fresh.manualLogins);
  });
});

describe('oldestFetch', () => {
  it('is the time of the oldest row, or of the last request when there is no row', () => {
    const rows = [ok('claude', 'work', [week(30, 24)]), ok('chatgpt', 'pro', [week(10, 24)])];
    const mixed = state(rows, LATER, { fetchedAt: new Map([['claude/work', LATER], ['chatgpt/pro', LOADED]]) });
    expect(oldestFetch(mixed)).toBe(LOADED);
    expect(oldestFetch(state([], LATER))).toBe(LATER);
  });
});
