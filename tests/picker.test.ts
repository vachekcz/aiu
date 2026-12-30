import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EXAMPLES, NOW as exampleNow } from '../scripts/readme-examples.ts';
import { pickAccount, type LiveRefresh, type PickerData } from '../src/picker.ts';
import { renderOverview, type ColorMode } from '../src/render.ts';
import type { AccountUsage } from '../src/types.ts';
import { terminal } from './helpers/terminal.ts';
import { usageBuilders } from './helpers/usage.ts';

const now = new Date('2026-11-18T22:00:00Z');
const { ok, failed, session, week } = usageBuilders(now);
const accounts = [
  ok('claude', 'personal', [session(100, 1), week(65, 24)]),
  ok('chatgpt', 'pro', [week(23, 12)]),
  ok('grok', 'main', [week(60, 10)]),
  ok('claude', 'work', [session(12, 3), week(30, 48)]),
];

type PickOptions = NonNullable<Parameters<typeof pickAccount>[3]>;
type Opening = Partial<Omit<PickerData, 'usages'>> & PickOptions & { now?: Date; color?: ColorMode };

/** Opens the picker on a fake terminal. By default nothing is active and the rows were loaded just now. */
const open = (tty: ReturnType<typeof terminal>, usages: AccountUsage[], opening: Opening = {}) => {
  const { activeIds = new Set(), cliLoginEnds, manualLogins, now: at = now, updatedAt = at, checkedAt = at, failed: stale, failure, color = 'none', ...options } = opening;
  const data = { usages, activeIds, cliLoginEnds, manualLogins, updatedAt, checkedAt, failed: stale, failure };
  return pickAccount(data, at, color, { ...tty.streams, ...options });
};

describe('interactive account picker', () => {
  it('notes when the logins of an account are about to end', async () => {
    const tty = terminal();
    const endsAt = new Date(now.getTime() + 90 * 60_000);
    const rows = [{ ...ok('claude', 'work', [week(30, 48)]), loginEndsAt: endsAt }];
    const picking = open(tty, rows, { cliLoginEnds: new Map([['claude/work', endsAt]]) });
    const frame = tty.screen();
    tty.input.write('q');
    await picking;
    expect(frame).toContain('usage login ends within 1h 30m');
    expect(frame).toContain('CLI login ends within 1h 30m');
  });

  it('keeps recommendations, all three tools and controls in a resized 80×24 picker', async () => {
    const example = EXAMPLES.find(({ interactive }) => interactive)!;
    const tty = terminal();
    const picking = open(tty, example.usages, { activeIds: new Set(example.activeIds), now: exampleNow, color: 'truecolor', tools: example.tools });
    const wide = tty.readOutput();
    tty.output.columns = 80;
    tty.output.emit('resize');
    const narrow = tty.screen();
    tty.input.write('\x1b[B\r');
    expect(await picking).toEqual({ action: 'switch', id: 'claude/team@example.com' });
    expect(wide).not.toContain('\x1b[K');
    expect(wide.match(/\x1b\[48;2;[^m]+m/g)).toEqual(['\x1b[48;2;29;59;67m']);
    const lines = narrow.split('\n');
    expect(lines.length).toBeLessThanOrEqual(24);
    expect(lines.every((line) => line.length < 80)).toBe(true);
    expect(lines.slice(1, 4)).toEqual([
      expect.stringMatching(/★ Claude +Switch to +me@example\.com/),
      expect.stringMatching(/✗ ChatGPT +Week full +pro@example\.com .*back in 1d 0h/),
      expect.stringMatching(/★ Grok +Keep using +me@example\.com/),
    ]);
    expect(narrow).toMatch(/❯ +★ me@example\.com/);
    expect(narrow).toMatch(/5h +Resets in │ Week +Resets in/);
    expect(narrow).toMatch(/20 % 4h 38m +│ +78 % 22h 18m/);
    expect(narrow).toMatch(/╭─ Tools .*\n│ claude .*\n│ codex .*\n│ grok .*\n╰─+╯/);
    expect(lines.at(-1)).toContain('Enter Switch');
  });

  it.each(EXAMPLES.filter((example) => !example.interactive))('matches the normal overview for $file apart from the cursor and controls', async (example) => {
    const tty = terminal();
    const activeIds = new Set(example.activeIds);
    const picking = open(tty, example.usages, { activeIds, color: 'truecolor', tools: example.tools });
    const text = tty.screen().split('\n').slice(0, -2).join('\n').replace('❯', ' ');
    tty.input.write('\x03');
    await picking;
    expect(text).toBe(renderOverview(example.usages, now, { activeIds, tools: example.tools, color: 'none' }));
  });

  it('uses the first inactive recommendation in CLI order and shows active accounts independently', async () => {
    const tty = terminal();
    const picking = open(tty, accounts, { activeIds: new Set(['claude/personal', 'chatgpt/pro']), color: 'truecolor' });
    const frame = tty.readOutput();
    tty.input.write('\r');
    expect(await picking).toEqual({ action: 'switch', id: 'claude/work' });
    expect(frame).toContain('\x1b[48;2;');
    const text = stripVTControlCharacters(frame);
    expect(text).toMatch(/Use now.*Accounts.*Claude.*ChatGPT.*Grok/s);
    expect(text).toMatch(/✓ ‖ personal +█████ 100 % +1h 0m +│ +███████░░░ +65 % +1d 0h/);
    expect(text).toMatch(/❯   ★ work +█░░░░ +12 % +3h 0m +│ +███░░░░░░░ +30 % +2d 0h/);
    expect(text).toMatch(/✓ ★ pro +— +— +│ +██░░░░░░░░ +23 % +12h 0m/);
    expect(text).toContain('↑↓ Move  Enter Switch  R Reauthorize  Q Quit');
  });

  it('skips an already active recommendation and wraps the arrow keys across groups', async () => {
    const tty = terminal();
    const picking = open(tty, accounts, { activeIds: new Set(['claude/work']) });
    const initial = tty.screen();
    tty.input.write('\x1b[B\x1b[B\x1b[A\r');
    expect(await picking).toEqual({ action: 'switch', id: 'grok/main' });
    expect(initial).toContain('❯   ★ pro');
    expect(tty.screen()).toContain('❯   ‖ personal');
  });

  it('shows when all recommendations are active and still allows manual selection', async () => {
    const tty = terminal();
    const active = new Set(['claude/work', 'chatgpt/pro', 'grok/main']);
    const picking = open(tty, accounts, { activeIds: active, color: 'basic' });
    tty.input.write('\x1b[A\r');
    expect(await picking).toEqual({ action: 'switch', id: 'claude/personal' });
    const text = tty.screen();
    expect(text).toContain('All recommendations already active');
    expect(text).toContain('✓ Already active  R Reauthorize');
  });

  it('requires a deliberate choice when no account can be recommended', async () => {
    const tty = terminal();
    const rows = [failed('claude', 'expired', 'Login expired'), ok('claude', 'blocked', [week(100, 10)])];
    const picking = open(tty, rows);
    const initial = tty.screen();
    tty.input.write('rR\r\x1b[B\r');
    expect(await picking).toEqual({ action: 'switch', id: 'claude/blocked' });
    expect(initial).toContain('No recommendation');
    expect(initial).toContain('↑↓ Move  Q Quit');
    expect(initial).not.toMatch(/Enter|R Reauthorize/);
    const text = tty.screen();
    expect(text).toContain('No recommendation');
    expect(text).toMatch(/! expired +Login expired/);
    expect(text).toContain('❯ ✗ blocked');
  });

  it('navigates the sorted rows including errors and identical labels across providers', async () => {
    const tty = terminal();
    const rows = [
      failed('grok', 'main', 'Login expired'),
      ok('claude', 'main', [week(10, 4)]),
      ok('grok', 'later', [week(10, 6)]),
      ok('grok', 'first', [week(15, 2)]),
    ];
    const picking = open(tty, rows);
    const first = tty.screen();
    tty.input.write('\x1b[B\x1b[B\r');
    expect(await picking).toEqual({ action: 'switch', id: 'grok/main' });
    expect(first).toContain('❯ ★ first');
    expect(tty.screen()).toContain('❯ ! main');
  });

  it.each(['r', 'R'])('reauthorizes only the selected account with %s', async (key) => {
    const tty = terminal();
    const picking = open(tty, accounts, { activeIds: new Set(['claude/personal']) });
    tty.input.write('\x1b[A' + key);
    expect(await picking).toEqual({ action: 'reauthorize', id: 'claude/personal' });
    expect(tty.input.isRaw).toBe(false);
    expect(tty.input.listenerCount('data')).toBe(0);
  });

  it('resumes on an expired account after the rows move and offers to reauthorize before switching', async () => {
    const tty = terminal();
    const rows = [...accounts, { ...failed('claude', 'old', 'Login expired'), loginRequired: true as const }];
    const picking = open(tty, rows, { activeIds: new Set(['claude/old']), selectedId: 'claude/old', notice: 'Try\x1b[31m again\x1b[0m\n\x07' });
    const frame = tty.readOutput();
    tty.input.write('\r');
    expect(await picking).toEqual({ action: 'switch', id: 'claude/old' });
    expect(frame).not.toContain('\x1b[31m');
    expect(frame).not.toContain('\x07');
    const text = stripVTControlCharacters(frame);
    expect(text).toContain('❯ ✓ ! old');
    expect(text).toContain('Try again\n  ↑↓ Move  Enter Reauthorize & switch  R Reauthorize');
  });

  it.each([
    ['claude', false, '  Enter Switch  R Reauthorize'],
    ['claude', true, '  Enter Reauthorize & switch  R Reauthorize'],
    ['chatgpt', false, '  Enter Reauthorize & switch  R Reauthorize'],
  ] as const)('says what Enter does on an expired %s account (active: %s)', async (provider, active, controls) => {
    const tty = terminal();
    const id = `${provider}/work`;
    const rows = [{ ...failed(provider, 'work', 'Login expired'), loginRequired: true as const }];
    const picking = open(tty, rows, { activeIds: new Set(active ? [id] : []), selectedId: id });
    const frame = tty.screen();
    tty.input.write('q');
    await picking;
    expect(frame).toContain(`↑↓ Move${controls}`);
  });

  it('offers the native Grok login and ignores R on a CLI-only account', async () => {
    const tty = terminal();
    const rows = [{ ...failed('grok', 'cli', 'Login expired'), loginRequired: true as const }, ...accounts];
    const picking = open(tty, rows, { selectedId: 'grok/cli', manualLogins: new Map([['grok/cli', 'grok login']]) });
    const frame = tty.screen();
    tty.input.write('Rr\r');
    expect(await picking).toEqual({ action: 'switch', id: 'grok/cli' });
    expect(frame).toContain('Enter Show login command');
    expect(frame).not.toMatch(/Reauthorize|Enter Switch/);
  });

  it('keeps long commands out of wrapped picker rows on narrow screens', async () => {
    const tty = terminal();
    tty.output.columns = 46;
    tty.output.rows = 10;
    const label = 'long-account-name@example.com';
    const id = `grok/${label}`;
    const hint = `aiu login grok --name ${label}`;
    const row = { ...failed('grok', label, 'Login expired'), loginRequired: true as const, hint };
    const picking = open(tty, [row], { selectedId: id, manualLogins: new Map([[id, hint]]) });
    const frame = tty.screen();
    tty.input.write('rq');
    expect(await picking).toBeNull();
    expect(frame).toContain('Enter Show login command');
    expect(frame).not.toContain('aiu login');
    expect(frame.split('\n').every((line) => line.length < 46)).toBe(true);
    expect(frame.split('\n').length).toBeLessThanOrEqual(10);
  });

  it('points to the printed login command when an automatic login hint would split', async () => {
    const tty = terminal();
    tty.output.columns = 38;
    const row = {
      ...failed('chatgpt', 'team@example.com', 'Login expired', 'aiu login chatgpt --name team@example.com'),
      loginRequired: true as const,
    };
    const picking = open(tty, [row], { selectedId: 'chatgpt/team@example.com' });
    const frame = tty.screen();
    tty.input.write('r');
    expect(await picking).toEqual({ action: 'reauthorize', id: 'chatgpt/team@example.com' });
    expect(frame).toContain('aiu -p');
    expect(frame).not.toContain('aiu log');
    expect(frame).toContain('Enter Reauthorize & switch');
  });

  it('scrolls through a tall account before moving the selection on a 38×8 screen', async () => {
    const tty = terminal();
    tty.output.columns = 38;
    tty.output.rows = 8;
    const { astra, limit } = usageBuilders(now);
    const label = 'long-account-name@example.com';
    const row = ok('chatgpt', label, [
      session(40, 2), week(23, 12), astra('available', null), limit('GPT-6 Pro 5h', 'model', 50, 2),
    ]);
    const id = 'chatgpt/' + label;
    const picking = open(tty, [row], { activeIds: new Set([id]) });
    const frames = [tty.screen()];
    for (let i = 0; i < 15 && !frames.at(-1)!.includes('GPT-6 Pro first'); i++) {
      tty.input.write('\x1b[B');
      frames.push(tty.screen());
    }
    tty.input.write('\x1b[A');
    const previous = tty.screen();
    tty.input.write('\r');
    expect(await picking).toEqual({ action: 'switch', id });
    expect(frames[0]).toContain('↓ More');
    expect(frames.at(-1)).toContain('GPT-6 Pro first');
    expect(frames.join('\n')).toMatch(/Resets in 12h 0m.*Burn +77 %/s);
    expect(previous).toBe(frames.at(-2));
    for (const frame of frames) {
      expect(frame).toContain('❯');
      expect(frame).toContain(label);
      expect(frame.split('\n').length).toBeLessThanOrEqual(8);
      expect(frame.split('\n').every((line) => line.length < 38)).toBe(true);
    }
  });

  it.each(['com', 'cat'])('keeps the distinguishing .%s suffix of a 64-character label while scrolling', async (suffix) => {
    const tty = terminal();
    tty.output.columns = 38;
    tty.output.rows = 8;
    const { astra, limit } = usageBuilders(now);
    const prefix = 'long-company-teams-with-multiple-identities.customer.example.';
    const rows = ['com', 'cat'].map((ending) => ok('chatgpt', prefix + ending, [
      session(40, 2), week(100, 12), astra('available', null), limit('GPT-6 Pro 5h', 'model', 50, 2),
    ]));
    const selectedId = 'chatgpt/' + prefix + suffix;
    const picking = open(tty, rows, { selectedId });
    const before = tty.screen();
    tty.input.write('\x1b[B');
    const after = tty.screen();
    tty.input.write('\r');
    expect(await picking).toEqual({ action: 'switch', id: selectedId });
    expect(before).toContain('↓ More');
    expect(after).not.toBe(before);
    expect(after.replace(/[│\s]/g, '')).toContain(prefix + suffix);
  });

  it('can reopen on the same terminal with a long notice and two lines of contextual actions', async () => {
    const tty = terminal();
    const first = open(tty, accounts, { selectedId: 'chatgpt/pro' });
    tty.input.write('R');
    const choice = await first;
    tty.screen();
    tty.output.columns = 38;
    tty.output.rows = 8;
    const rows = [{ ...failed('chatgpt', 'pro', 'Login expired'), loginRequired: true as const }];
    const resumed = open(tty, rows, { selectedId: choice?.id, notice: 'Login failed. ' + 'x'.repeat(100) });
    const frame = tty.screen();
    tty.input.write('q');
    expect(await resumed).toBeNull();
    expect(frame).toContain('❯ ! pro');
    expect(frame).toContain('…\n  ↑↓ Move  Enter Reauthorize & switch\n  R Reauthorize  Q Quit');
    expect(frame.split('\n').length).toBeLessThanOrEqual(8);
    expect(frame.split('\n').every((line) => line.length < 38)).toBe(true);
  });

  it('falls back to the recommendation when the previous selection is gone and clears feedback on movement', async () => {
    const tty = terminal();
    const picking = open(tty, accounts, { selectedId: 'claude/removed', notice: 'Refreshed' });
    const initial = tty.screen();
    tty.input.write('\x1b[Br');
    expect(await picking).toEqual({ action: 'reauthorize', id: 'chatgpt/pro' });
    expect(initial).toContain('❯ ★ work');
    expect(initial).toContain('Refreshed');
    expect(tty.screen()).not.toContain('Refreshed');
  });

  it.each(['q', 'Q', '\x1b', '\x03'])('cancels on %j and restores the terminal', async (key) => {
    const tty = terminal();
    const picking = open(tty, accounts);
    expect(tty.input.isRaw).toBe(true);
    tty.input.write(key);
    expect(await picking).toBeNull();
    expect(tty.input.isRaw).toBe(false);
    expect(tty.input.isPaused()).toBe(true);
    expect(tty.input.listenerCount('data')).toBe(0);
    expect(tty.output.listenerCount('resize')).toBe(0);
    expect(tty.readOutput()).toContain('\x1b[?25h\x1b[?1049l');
  });

  it('restores a previously flowing terminal on EOF', async () => {
    const tty = terminal();
    tty.input.resume();
    tty.input.isRaw = true;
    const picking = open(tty, accounts);
    tty.input.end();
    expect(await picking).toBeNull();
    expect(tty.input.isRaw).toBe(true);
    expect(tty.input.isPaused()).toBe(false);
  });

  it('keeps the selection visible on resize and ignores Enter while the list is hidden', async () => {
    const tty = terminal();
    const rows = Array.from({ length: 20 }, (_, i) => ok('claude', `account-${i}`, [week(10, 20 - i)]));
    const picking = open(tty, rows);
    tty.screen();
    tty.output.columns = 20;
    tty.output.emit('resize');
    tty.input.write('r\r');
    const narrow = tty.screen();
    tty.output.columns = 45;
    tty.output.rows = 8;
    tty.output.emit('resize');
    const resized = tty.screen();
    tty.input.write('\x1b[B\r');
    expect(await picking).toEqual({ action: 'switch', id: 'claude/account-18' });
    expect(narrow).toContain('Enlarge terminal');
    expect(resized).toContain('❯ ★ account-19');
    expect(resized).toContain('Enter Switch\n  R Reauthorize');
    expect(resized.split('\n').length).toBeLessThanOrEqual(8);
    expect(resized.split('\n').every((line) => line.length < 45)).toBe(true);
  });

  it('scrolls between the advice and tools on a short terminal without selecting a heading', async () => {
    const tty = terminal();
    tty.output.rows = 12;
    tty.output.columns = 80;
    const tools = [{ id: 'claude' as const, installed: '2.1.330', latest: null, updateAvailable: false }];
    const picking = open(tty, accounts, { tools });
    tty.screen();
    tty.input.write('\x1b[A');
    tty.screen();
    tty.input.write('\x1b[A');
    const last = tty.screen();
    tty.input.write('\x1b[B');
    const first = tty.screen();
    tty.input.write('\r');
    expect(await picking).toEqual({ action: 'switch', id: 'claude/personal' });
    expect(last).toContain('❯ ★ main');
    expect(last).toContain('Tools');
    expect(first).toContain('Use now');
    expect(first).toContain('❯ ‖ personal');
  });

  it('refuses redirected input before changing terminal mode', async () => {
    const tty = terminal();
    tty.input.isTTY = false;
    await expect(open(tty, accounts)).rejects.toThrow('requires a terminal');
    expect(tty.output.read()).toBeNull();
  });
});

describe('adding an account', () => {
  const addable = ['claude', 'chatgpt', 'grok'] as const;
  const MENU = '  Add account:  1 Claude  2 ChatGPT  3 Grok  Esc Back';
  const footer = (frame: string) => frame.split('\n').at(-1);

  it.each(['a', 'A'])('offers the services on %s and keeps the table', async (key) => {
    const tty = terminal();
    const picking = open(tty, accounts, { addable });
    const before = tty.screen();
    tty.input.write(key);
    const menu = tty.screen();
    tty.input.write('2');
    expect(await picking).toEqual({ action: 'add', provider: 'chatgpt', id: 'claude/work' });
    expect(footer(before)).toBe('  ↑↓ Move  Enter Switch  R Reauthorize  A Add  Q Quit');
    expect(footer(menu)).toBe(MENU);
    expect(menu).toContain('❯ ★ work');
    expect(tty.input.isRaw).toBe(false);
  });

  it.each([['+', 'claude'], ['ě', 'chatgpt'], ['š', 'grok']])('takes the unshifted Czech digit key %s', async (key, provider) => {
    const tty = terminal();
    const picking = open(tty, accounts, { addable });
    tty.input.write('a' + key);
    expect(await picking).toMatchObject({ action: 'add', provider });
  });

  it('goes back to the table on Esc and ignores the other keys in the choice', async () => {
    const tty = terminal();
    const picking = open(tty, accounts, { addable, notice: 'Login failed' });
    expect(tty.screen()).toContain('Login failed');
    tty.input.write('a49r\r\x1b[B');
    const menu = tty.screen();
    expect(footer(menu)).toBe(MENU);
    expect(menu).not.toContain('Login failed');
    tty.input.write('\x1b');
    // Node waits for the rest of an escape sequence before it reports a lone Esc.
    await vi.waitFor(() => expect(tty.screen()).toContain('Enter Switch'), { timeout: 3_000 });
    tty.input.write('1\r');
    expect(await picking).toEqual({ action: 'switch', id: 'claude/work' });
  });

  it.each(['q', '\x03'])('quits from the choice on %j', async (key) => {
    const tty = terminal();
    const picking = open(tty, accounts, { addable });
    tty.input.write('a' + key);
    expect(await picking).toBeNull();
  });

  it('does not ask when there is only one service', async () => {
    const tty = terminal();
    const picking = open(tty, accounts, { addable: ['claude'] });
    tty.input.write('a');
    expect(await picking).toEqual({ action: 'add', provider: 'claude', id: 'claude/work' });
  });

  it('has neither the key nor the hint without services', async () => {
    const tty = terminal();
    const picking = open(tty, accounts);
    tty.input.write('a1\r');
    expect(await picking).toEqual({ action: 'switch', id: 'claude/work' });
    expect(tty.screen()).not.toContain('A Add');
  });

  it('opens without accounts and says how to add one', async () => {
    const tty = terminal();
    const tools = [
      { id: 'claude' as const, installed: '2.1.330', latest: '2.1.341', updateAvailable: true },
    ];
    const live = {
      intervalMs: 60_000, now: () => now,
      load: async () => { throw new Error('Unexpected load'); },
    };
    const picking = open(tty, [], { addable, tools, live });
    const frame = tty.screen();
    tty.input.write('\r\x1b[Br\x1b[Aa3');
    expect(await picking).toEqual({ action: 'add', provider: 'grok' });
    expect(frame).toMatch(/^╭─ Tools ─+ 1 update · aiu update ─╮/);
    expect(frame).not.toMatch(/Use now|Accounts|❯|Updated/);
    expect(frame.split('\n').slice(-2)).toEqual([
      'No accounts yet. Press A to add one.', '  A Add  Space Refresh  Q Quit',
    ]);
  });

  it('closes at once when there is neither an account nor a service', async () => {
    const tty = terminal();
    expect(await open(tty, [])).toBeNull();
    expect(tty.readOutput()).toBe('');
  });

  it('keeps one footer line on 80 columns, with the Space hint', async () => {
    const live = {
      intervalMs: 60_000, now: () => now,
      load: async () => { throw new Error('Unexpected load'); },
    };
    for (const active of [new Set<string>(), new Set(['claude/work', 'chatgpt/pro', 'grok/main'])]) {
      const tty = terminal();
      tty.output.columns = 80;
      const picking = open(tty, accounts, { activeIds: active, addable, live });
      const frame = tty.screen();
      tty.input.write('q');
      await picking;
      expect(footer(frame)).toMatch(/^ {2}↑↓ Move .* R Reauthorize {2}A Add {2}Space Refresh {2}Q Quit$/);
      expect(footer(frame)!.length).toBeLessThan(80);
    }
  });

  it('wraps the controls and the choice on a 38×8 screen, where Esc still quits when even that is too large', async () => {
    const tty = terminal();
    tty.output.columns = 38;
    tty.output.rows = 8;
    const rows = [{ ...failed('chatgpt', 'work', 'Login expired'), loginRequired: true as const }];
    const picking = open(tty, rows, { selectedId: 'chatgpt/work', addable });
    const controls = tty.screen();
    tty.input.write('a');
    const menu = tty.screen();
    tty.output.columns = 20;
    tty.output.emit('resize');
    tty.input.write('1'); // Not visible, so it must not start a login.
    const tiny = tty.screen();
    tty.input.end('\x1b');
    expect(await picking).toBeNull();
    expect(controls).toContain('  ↑↓ Move  Enter Reauthorize & switch\n  R Reauthorize  A Add  Q Quit');
    expect(menu).toContain('\n  Add account:  1 Claude  2 ChatGPT\n  3 Grok  Esc Back');
    expect(tiny).toContain('Enlarge terminal or press Esc');
    for (const frame of [controls, menu]) {
      expect(frame.split('\n').length).toBeLessThanOrEqual(8);
      expect(frame.split('\n').every((line) => line.length < 38)).toBe(true);
    }
  });

  it('keeps the choice open when a load finishes, also one that brings the first account', async () => {
    vi.useFakeTimers({ now });
    try {
      const tty = terminal();
      const load = vi.fn<LiveRefresh['load']>(async () => ({
        usages: accounts, activeIds: new Set(), updatedAt: new Date(), checkedAt: new Date(),
      }));
      const live = { intervalMs: 60_000, now: () => new Date(), load };
      const picking = open(tty, [], { addable, live });
      tty.input.write('a');
      tty.screen();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(load).toHaveBeenCalledOnce();
      const frame = tty.screen();
      expect(frame).toContain('❯ ★ work');
      expect(frame).toContain(MENU);
      tty.input.write('1');
      expect(await picking).toEqual({ action: 'add', provider: 'claude', id: 'claude/work' });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('live refresh', () => {
  type Load = LiveRefresh['load'];
  const liveWith = (load: Load): LiveRefresh => ({ intervalMs: 60_000, now: () => new Date(), load });
  /** What a load returns when every row was fetched just now. */
  const loaded = (usages: AccountUsage[], overrides: Partial<PickerData> = {}): PickerData => ({
    usages, activeIds: new Set(), updatedAt: new Date(), checkedAt: new Date(), ...overrides,
  });
  const withWork = (percent: number) => accounts.map((row) => (row.account.label === 'work' ? ok('claude', 'work', [session(12, 3), week(percent, 48)]) : row));
  const top = (frame: string) => frame.split('\n')[0];
  /** Space is ignored right after a load, so let that gap pass before pressing it. */
  const settle = () => vi.advanceTimersByTimeAsync(2_000);

  beforeEach(() => {
    vi.useFakeTimers({ now });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows the age and the countdown, and a tick rewrites only that line', async () => {
    const tty = terminal();
    const load = vi.fn<Load>();
    const picking = open(tty, accounts, { live: liveWith(load) });
    const first = tty.screen();
    await vi.advanceTimersByTimeAsync(1_000);
    const tick = tty.screen();
    tty.input.write('q');
    expect(await picking).toBeNull();
    expect(top(first)).toMatch(/^╭─ Use now ─+ Updated 0s ago · refresh in 1m 0s ─╮$/);
    expect(first).toContain('R Reauthorize  Space Refresh  Q Quit');
    expect(tick).toMatch(/^╭─ Use now ─+ Updated 1s ago · refresh in 59s ─╮$/);
    expect(load).not.toHaveBeenCalled();
  });

  it.each([
    [true, 0, /─ Refresh failed · data 0s old · retry in 1m 0s ─╮$/],
    [false, 30_000, /─ Updated 30s ago · refresh in 1m 0s ─╮$/],
  ])('trusts failed: %s over the age of the rows', async (failure, ageMs, status) => {
    const tty = terminal();
    const updatedAt = new Date(now.getTime() - ageMs);
    const picking = open(tty, accounts, { failed: failure, updatedAt, live: liveWith(vi.fn<Load>()) });
    const frame = tty.screen();
    tty.input.write('q');
    await picking;
    expect(top(frame)).toMatch(status);
  });

  it('loads again after the interval and shows the new limits', async () => {
    const tty = terminal();
    const pending = Promise.withResolvers<PickerData>();
    const load = vi.fn<Load>(() => pending.promise);
    const picking = open(tty, accounts, { live: liveWith(load) });
    await vi.advanceTimersByTimeAsync(59_000);
    expect(load).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(load).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal), false);
    expect(tty.screen()).toMatch(/╭─ Use now ─+ Refreshing… ─╮$/);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(tty.readOutput()).toBe('');
    pending.resolve(loaded(withWork(55)));
    await vi.advanceTimersByTimeAsync(0);
    const fresh = tty.screen();
    tty.input.write('q');
    await picking;
    expect(fresh).toMatch(/╭─ Use now ─+ Updated 0s ago · refresh in 1m 0s ─╮/);
    expect(fresh).toMatch(/work +█░░░░ +12 % +2h 59m +│ +██████░░░░ +55 % +1d 23h/);
    expect(load).toHaveBeenCalledOnce();
  });

  it('loads at once on Space, but never twice at a time', async () => {
    const tty = terminal();
    const pending = Promise.withResolvers<PickerData>();
    const load = vi.fn<Load>(() => pending.promise);
    const picking = open(tty, accounts, { live: liveWith(load) });
    await settle();
    tty.input.write('  ');
    expect(load).toHaveBeenCalledOnce();
    pending.resolve(loaded(accounts));
    await settle();
    tty.input.write(' ');
    expect(load).toHaveBeenCalledTimes(2);
    tty.input.write('q');
    await picking;
  });

  it('ignores Space for two seconds after a load, so a held key does not flood the services', async () => {
    const tty = terminal();
    const load = vi.fn<Load>(async () => loaded(accounts));
    const picking = open(tty, accounts, { live: liveWith(load) });
    tty.input.write(' ');
    await vi.advanceTimersByTimeAsync(1_999);
    tty.input.write(' ');
    expect(load).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    tty.input.write(' ');
    expect(load).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(0);
    tty.input.write(' '.repeat(20));
    await vi.advanceTimersByTimeAsync(1_999);
    tty.input.write(' ');
    expect(load).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    tty.input.write(' ');
    expect(load).toHaveBeenCalledTimes(2);
    tty.input.write('q');
    await picking;
  });

  it('tells the load whether Space or the timer asked for it', async () => {
    const tty = terminal();
    const load = vi.fn<Load>(async () => loaded(accounts));
    const picking = open(tty, accounts, { live: liveWith(load) });
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(2_000);
    tty.input.write(' ');
    await vi.advanceTimersByTimeAsync(0);
    expect(load.mock.calls.map(([, manual]) => manual)).toEqual([false, true]);
    tty.input.write('q');
    await picking;
  });

  it('drops the failure it opened with once a load succeeds', async () => {
    const tty = terminal();
    const load = vi.fn<Load>(async () => loaded(accounts));
    const failure = 'Could not refresh claude/work: Claude usage HTTP 429';
    const picking = open(tty, accounts, { failure, live: liveWith(load) });
    expect(tty.screen()).toContain('Could not refresh claude/work');
    await vi.advanceTimersByTimeAsync(60_000);
    tty.output.emit('resize');
    const recovered = tty.readOutput();
    tty.input.write('q');
    await picking;
    expect(recovered.slice(recovered.lastIndexOf('╭─ Use now'))).not.toContain('Could not refresh');
  });

  it('ignores Space for two seconds after a failed load too', async () => {
    const tty = terminal();
    const load = vi.fn<Load>(async () => loaded(accounts, { updatedAt: now, failure: 'Could not refresh claude/work: Timed out' }));
    const picking = open(tty, accounts, { live: liveWith(load) });
    await settle();
    tty.input.write(' ');
    await vi.advanceTimersByTimeAsync(0);
    tty.input.write(' '.repeat(20));
    await vi.advanceTimersByTimeAsync(1_999);
    tty.input.write(' ');
    expect(load).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    tty.input.write(' ');
    expect(load).toHaveBeenCalledTimes(2);
    tty.input.write('q');
    await picking;
  });

  it('keeps the cursor on the same account when the new limits change the order', async () => {
    const tty = terminal();
    const before = [ok('claude', 'first', [week(15, 2)]), ok('claude', 'later', [week(10, 6)])];
    const after = [ok('claude', 'first', [week(15, 12)]), ok('claude', 'later', [week(10, 6)])];
    const load = vi.fn<Load>(async () => loaded(after));
    const picking = open(tty, before, { live: liveWith(load) });
    const initial = tty.screen();
    await settle();
    tty.input.write(' ');
    await vi.advanceTimersByTimeAsync(0);
    tty.output.emit('resize');
    const frames = tty.screen();
    tty.input.write('\r');
    expect(await picking).toEqual({ action: 'switch', id: 'claude/first' });
    expect(initial).toMatch(/❯ [★ ] first .*\n.* later /);
    expect(frames).toMatch(/ later .*\n│ ❯ +first /);
  });

  it('falls back to the recommendation when the selected account is gone', async () => {
    const tty = terminal();
    const load = vi.fn<Load>(async () => loaded(accounts.filter((row) => row.account.label !== 'personal')));
    const picking = open(tty, accounts, { selectedId: 'claude/personal', live: liveWith(load) });
    const initial = tty.screen();
    await settle();
    tty.input.write(' ');
    await vi.advanceTimersByTimeAsync(0);
    tty.input.write('\r');
    // Without personal, ChatGPT is the first service, so its account is the first recommendation.
    expect(await picking).toEqual({ action: 'switch', id: 'chatgpt/pro' });
    expect(initial).toContain('❯ ‖ personal');
  });

  it('survives a load that returns no account at all', async () => {
    const tty = terminal();
    const load = vi.fn<Load>(async () => loaded([]));
    const picking = open(tty, accounts, { live: liveWith(load) });
    await settle();
    tty.input.write(' ');
    await vi.advanceTimersByTimeAsync(0);
    tty.screen();
    tty.input.write('\x1b[B\x1b[A\rr');
    tty.output.emit('resize');
    const empty = tty.screen();
    tty.input.write('q');
    expect(await picking).toBeNull();
    expect(empty).toContain('\n  Space Refresh  Q Quit');
    expect(empty).not.toContain('❯');
  });

  it('keeps the rows of a failed load, says why once and recovers with the next load', async () => {
    const tty = terminal();
    const failure = 'Could not refresh claude/work: Timed\x1b[31m out\x07';
    const load = vi.fn<Load>()
      .mockImplementationOnce(async () => loaded(accounts, { updatedAt: now, failure }))
      .mockImplementationOnce(async () => loaded(accounts));
    const picking = open(tty, accounts, { live: liveWith(load) });
    await vi.advanceTimersByTimeAsync(60_000);
    tty.output.emit('resize');
    const failed = tty.readOutput();
    const text = stripVTControlCharacters(failed);
    tty.input.write('\x1b[B');
    const moved = tty.screen();
    await vi.advanceTimersByTimeAsync(60_000);
    tty.output.emit('resize');
    const recovered = tty.screen();
    tty.input.write('q');
    await picking;
    expect(top(text.slice(text.lastIndexOf('╭─ Use now')))).toMatch(/─ Refresh failed · data 1m 0s old · retry in 1m 0s ─╮$/);
    expect(text).toContain('Could not refresh claude/work: Timed out\n  ↑↓ Move');
    expect(failed).not.toContain('\x1b[31m');
    expect(failed).not.toContain('\x07');
    expect(text).toMatch(/work +█░░░░ +12 %/);
    expect(moved).not.toContain('Could not refresh');
    expect(moved).toContain('Refresh failed');
    expect(top(recovered.slice(recovered.lastIndexOf('╭─ Use now')))).toMatch(/─ Updated 0s ago · refresh in 1m 0s ─╮$/);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('clears the reason of a failed load once a load succeeds', async () => {
    const tty = terminal();
    const load = vi.fn<Load>()
      .mockImplementationOnce(async () => loaded(accounts, { updatedAt: now, failure: 'Could not refresh claude/work: Timed out' }))
      .mockImplementationOnce(async () => loaded(accounts));
    const picking = open(tty, accounts, { notice: 'Reauthorized', live: liveWith(load) });
    const opened = tty.screen();
    await vi.advanceTimersByTimeAsync(120_000);
    tty.output.emit('resize');
    const recovered = tty.screen();
    tty.input.write('q');
    await picking;
    expect(opened).toContain('Reauthorized');
    expect(recovered.slice(recovered.lastIndexOf('╭─ Use now'))).not.toMatch(/Could not refresh|Reauthorized/);
  });

  it('treats a rejected load as a failed one and tries again an interval later', async () => {
    const tty = terminal();
    const load = vi.fn<Load>().mockRejectedValueOnce(new Error('boom')).mockImplementation(async () => loaded(accounts));
    const picking = open(tty, accounts, { live: liveWith(load) });
    await vi.advanceTimersByTimeAsync(60_000);
    tty.output.emit('resize');
    const failed = tty.screen();
    await vi.advanceTimersByTimeAsync(59_000);
    expect(load).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(load).toHaveBeenCalledTimes(2);
    tty.input.write('q');
    await picking;
    const frame = failed.slice(failed.lastIndexOf('╭─ Use now'));
    expect(top(frame)).toMatch(/─ Refresh failed · data 1m 0s old · retry in 1m 0s ─╮$/);
    expect(frame).toContain('Could not refresh: boom\n  ↑↓ Move');
    expect(frame).toMatch(/work +█░░░░ +12 %/);
  });

  it('gives up a running load when the picker closes and ignores its result', async () => {
    const tty = terminal();
    const pending = Promise.withResolvers<PickerData>();
    const load = vi.fn<Load>(() => pending.promise);
    const picking = open(tty, accounts, { live: liveWith(load) });
    await settle();
    tty.input.write(' ');
    const signal = load.mock.calls[0]![0];
    expect(signal.aborted).toBe(false);
    tty.input.write('q');
    expect(await picking).toBeNull();
    expect(signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    tty.readOutput();
    pending.resolve(loaded(withWork(55)));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(tty.readOutput()).toBe('');
  });

  it('writes nothing on a tick while the screen is too small or the top border is out of view', async () => {
    const small = terminal();
    small.output.columns = 20;
    const hidden = open(small, accounts, { live: liveWith(vi.fn<Load>()) });
    expect(small.screen()).toContain('Enlarge terminal');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(small.readOutput()).toBe('');
    small.input.write('q');
    await hidden;

    const short = terminal();
    short.output.columns = 50;
    short.output.rows = 8;
    const rows = Array.from({ length: 20 }, (_, i) => ok('claude', `account-${i}`, [week(10, 20 - i)]));
    const scrolled = open(short, rows, { live: liveWith(vi.fn<Load>()) });
    short.input.write('\x1b[A');
    expect(short.screen().split('\n').at(-3)).not.toContain('Use now');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(short.readOutput()).toBe('');
    short.input.write('q');
    await scrolled;
  });

  it('loads at once when the data is already overdue, and only once', async () => {
    const tty = terminal();
    const stale = new Date(now.getTime() - 3 * 3_600_000);
    const load = vi.fn<Load>(() => new Promise(() => undefined));
    const picking = open(tty, accounts, { updatedAt: stale, checkedAt: stale, live: liveWith(load) });
    const opened = tty.screen();
    await vi.advanceTimersByTimeAsync(5_000);
    tty.input.write('q');
    await picking;
    expect(top(opened)).toMatch(/─ Updated 3h 0m ago · refresh in 0s ─╮$/);
    expect(opened).toMatch(/╭─ Use now ─+ Refreshing… ─╮$/);
    expect(load).toHaveBeenCalledOnce();
  });

  it('drops the Space hint from a narrow footer but keeps the key', async () => {
    const tty = terminal();
    tty.output.columns = 38;
    const load = vi.fn<Load>(() => new Promise(() => undefined));
    const picking = open(tty, accounts, { live: liveWith(load) });
    const frame = tty.screen();
    await settle();
    tty.input.write(' q');
    await picking;
    expect(frame).toContain('  ↑↓ Move  Enter Switch\n  R Reauthorize  Q Quit');
    expect(frame.split('\n').every((line) => line.length < 38)).toBe(true);
    expect(load).toHaveBeenCalledOnce();
  });

  it('starts no timer and ignores Space without the live option', async () => {
    const tty = terminal();
    const picking = open(tty, accounts);
    const frame = tty.screen();
    tty.input.write(' ');
    expect(vi.getTimerCount()).toBe(0);
    expect(tty.readOutput()).toBe('');
    tty.input.write('q');
    await picking;
    expect(frame).not.toMatch(/Space|Updated/);
  });
});
