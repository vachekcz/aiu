import { describe, expect, it } from 'vitest';
import {
  colorMode,
  formatCountdown,
  formatElapsed,
  layoutOverview,
  renderJson,
  renderOverview,
  renderPicker,
  renderTools,
  renderUpdateOutcome,
  TRUECOLOR_PALETTE,
  type ColorMode,
  type RefreshStatus,
} from '../src/render.ts';
import type { ToolStatus } from '../src/tools.ts';
import type { AccountUsage, Limit } from '../src/types.ts';
import { usageBuilders } from './helpers/usage.ts';

const now = new Date('2026-11-18T22:00:00Z');
const minutes = (count: number) => new Date(now.getTime() + count * 60_000);

const usages: AccountUsage[] = [
  {
    account: { provider: 'claude', label: 'personal' },
    status: 'ok',
    plan: 'max',
    limits: [
      { label: '5h', kind: 'session', percent: 80, resetsAt: minutes(80), severity: 'critical' },
      {
        label: 'Week (Fable)',
        kind: 'model',
        percent: 100,
        resetsAt: new Date('2026-11-20T18:00:00Z'),
        severity: 'critical',
      },
    ],
  },
  {
    account: { provider: 'grok', label: 'main' },
    status: 'error',
    message: 'cookie expired',
    hint: 'aiu login grok --name main',
  },
];


describe('formatCountdown', () => {
  it('returns empty string for unknown reset', () => {
    expect(formatCountdown(null, now)).toBe('');
  });
  it('uses minutes under one hour', () => {
    expect(formatCountdown(minutes(30), now)).toBe('30m');
  });
  it('uses hours and minutes under one day', () => {
    expect(formatCountdown(minutes(72), now)).toBe('1h 12m');
  });
  it('uses days and hours from one day on', () => {
    expect(formatCountdown(minutes(2 * 24 * 60 + 2 * 60 + 30), now)).toBe('2d 2h');
    expect(formatCountdown(minutes(24 * 60), now)).toBe('1d 0h');
  });
  it('rounds up, so a reset seconds away is not "0m"', () => {
    expect(formatCountdown(new Date(now.getTime() + 20_000), now)).toBe('1m');
  });
  it('says now for a past reset', () => {
    expect(formatCountdown(minutes(-1), now)).toBe('now');
  });
});


describe('colorMode', () => {
  it('requires a TTY and no NO_COLOR', () => {
    expect(colorMode({ isTTY: false }, { COLORTERM: 'truecolor' })).toBe('none');
    expect(colorMode({ isTTY: true }, { NO_COLOR: '1', COLORTERM: 'truecolor' })).toBe('none');
    expect(colorMode({ isTTY: true }, {})).toBe('basic');
    expect(colorMode({ isTTY: true }, { NO_COLOR: '' })).toBe('basic');
  });

  it('uses 24-bit colour when the terminal announces it in COLORTERM', () => {
    expect(colorMode({ isTTY: true }, { COLORTERM: 'truecolor' })).toBe('truecolor');
    expect(colorMode({ isTTY: true }, { COLORTERM: '24bit' })).toBe('truecolor');
    expect(colorMode({ isTTY: true }, { COLORTERM: 'yes' })).toBe('basic');
  });
});

describe('renderJson', () => {
  it('distinguishes CLI activity from the usage recommendation, even on a failed account', () => {
    const data = JSON.parse(renderJson(usages, now, [], new Set(['grok/main'])));
    expect(data.accounts).toMatchObject([{ id: 'claude/personal', active: false }, { id: 'grok/main', active: true }]);
    expect(data.recommendation.providers[0].accountId).toBe('claude/personal');
  });

  it('serialises accounts with ids, limits and errors', () => {
    expect(JSON.parse(renderJson(usages, now))).toEqual({
      generatedAt: now.toISOString(),
      accounts: [
        {
          id: 'claude/personal',
          provider: 'claude',
          label: 'personal',
          status: 'ok',
          plan: 'max',
          limits: [
            { label: '5h', kind: 'session', percent: 80, resetsAt: minutes(80).toISOString(), severity: 'critical' },
            {
              label: 'Week (Fable)',
              kind: 'model',
              percent: 100,
              resetsAt: '2026-11-20T18:00:00.000Z',
              severity: 'critical',
            },
          ],
        },
        {
          id: 'grok/main',
          provider: 'grok',
          label: 'main',
          status: 'error',
          message: 'cookie expired',
          hint: 'aiu login grok --name main',
        },
      ],
      recommendation: {
        providers: [{ provider: 'claude', accountId: 'claude/personal', sessionLeft: 20, sessionLabel: '5h' }],
        models: [
          {
            provider: 'claude',
            label: 'Week (Fable)',
            availableOn: [],
            availableAt: '2026-11-20T18:00:00.000Z',
            availableAccountId: 'claude/personal',
          },
        ],
        plan: [
          {
            provider: 'claude',
            steps: [],
            back: [{ label: 'Week (Fable)', accountId: 'claude/personal', at: '2026-11-20T18:00:00.000Z' }],
          },
        ],
      },
      tools: [],
    });
  });
});


/** Compare column text separately from the frame's right padding. */
function panelRows(output: string, title: string) {
  const lines = output.split('\n');
  const start = lines.findIndex((line) => line.startsWith(`╭─ ${title} `));
  expect(start).toBeGreaterThanOrEqual(0);
  const end = lines.findIndex((line, i) => i > start && line.startsWith('╰'));
  expect(end).toBeGreaterThan(start);
  return lines.slice(start + 1, end).map((line) => line.slice(2, -2).trimEnd());
}

describe('renderOverview', () => {
  const { at, session, week, fable, astra, ok } = usageBuilders(now);
  const claude = (label: string, limits: Limit[]) => ok('claude', label, limits);
  const chatgpt = (label: string, limits: Limit[]) => ok('chatgpt', label, limits);
  const plain = (usages: AccountUsage[]) => renderOverview(usages, now, { color: 'none' });
  const RED = '\x1b[31m';
  const YELLOW = '\x1b[33m';
  const DIM = '\x1b[2m';

  it('shows active and recommended independently while keeping provider headers and labels aligned', () => {
    const rows = [
      claude('main', [session(100, 2), week(30, 12)]),
      claude('spare', [week(40, 48)]),
      chatgpt('main', [week(25, 30)]),
      ...usages.slice(1),
    ];
    const activeIds = new Set(['claude/main', 'chatgpt/main', 'grok/main']);
    const output = renderOverview(rows, now, { color: 'none', activeIds });
    expect(output).toContain('      Claude');
    expect(output).toContain('  ✓ ‖ main');
    expect(output).toContain('    ★ spare');
    expect(output).toContain('  ✓ ★ main');
    expect(panelRows(output, 'Accounts').join('\n')).toContain('      Grok\n  ✓ ! main');
    expect(output).toMatch(/★ Claude +Switch to +spare/);
    expect(output).toMatch(/★ ChatGPT +Keep using +main/);
    const colored = renderOverview(rows, now, { color: 'basic', activeIds });
    expect(colored).toContain('\x1b[32m✓\x1b[0m \x1b[33m★\x1b[0m');
  });

  it('keeps the active marker when usage is exhausted or unavailable and scopes it by provider', () => {
    const rows = [claude('main', [week(100, 24)]), chatgpt('empty', []), ...usages.slice(1)];
    const activeIds = new Set(['claude/main', 'chatgpt/empty']);
    const output = renderOverview(rows, now, { color: 'none', activeIds });
    expect(output).toContain('  ✓ ✗ main');
    expect(output).toContain('  ✓   empty');
    expect(output).toContain('    ! main');
    expect(output).not.toContain('✓ ! main');
  });

  it('uses the reported allowance period for both the recommendation and the account', () => {
    const monthly = ok('grok', 'cli', [week(100, 48, 'Month')]);
    const output = plain([monthly]);
    expect(output).toMatch(/✗ Grok +Month full +cli/);
    expect(output).toMatch(/Grok +Month +Resets in/);
    expect(output).toContain('month used up · back in 2d 0h');
    expect(output).not.toMatch(/week/i);
    const mixed = plain([monthly, ok('grok', 'web', [week(21, 12, 'Week')])]);
    expect(mixed).toMatch(/web +Week +[█░]+ +21 %/);
    expect(mixed).toMatch(/cli +Month +[█░]+ +100 %/);
  });

  it('names the account to use now, then lists accounts by weekly reset with shared columns', () => {
    const output = plain([
      claude('dotidot', [session(3, 4.5), week(9, 163), fable(0, 163)]),
      claude('info', [session(0, null), week(79, 96), fable(100, 96)]),
      claude('pvachek', [session(20, 4.5), week(78, 22.25), fable(100, 22.25)]),
      chatgpt('ja', [week(100, 24.5, 'Week'), astra('blocked', 24.5)]),
    ]);
    expect(output.split('\n').filter(Boolean).every((line) => line.length === output.indexOf('\n'))).toBe(true);
    expect(panelRows(output, 'Use now')).toEqual([
      '★ Claude   Switch to  pvachek  22 % lapses in 22h 15m · 5h 80 % free',
      '✗ ChatGPT  Week full  ja — back in 1d 0h',
    ]);
    expect(panelRows(output, 'Accounts')).toEqual([
      '    Claude   5h           Resets in  │  Week              Resets in  Fable        Burn',
      '  ★ pvachek  █░░░░  20 %  4h 30m     │  ████████░░  78 %  22h 15m    ✗ used        22 %',
      '    info     ░░░░░   0 %  —          │  ████████░░  79 %  4d 0h      ✗ used        21 %',
      '    dotidot  ░░░░░   3 %  4h 30m     │  █░░░░░░░░░   9 %  6d 19h       0 %         91 %  Fable first',
      '',
      '    ChatGPT  5h           Resets in  │  Week              Resets in  gpt-6-astra  Burn',
      '  ✗ ja       —            —          │  ██████████ 100 %  1d 0h      ✗ used       —      week used up · back in 1d 0h',
    ]);
  });

  it('shows the short reset even before the limit is reached and dims the divider', () => {
    const rows = [claude('active', [session(79, 17 / 60), week(46, 32)]), claude('due', [session(2, 0), week(4, 48)])];
    const lines = panelRows(plain(rows), 'Accounts');
    expect(lines[1]).toMatch(/79 % +17m +│ +[█░]+ +46 % +1d 8h/);
    expect(lines[2]).toMatch(/2 % +now +│ +[█░]+ +4 % +2d 0h/);
    expect(renderOverview(rows, now, { color: 'basic' })).toContain(`  ${DIM}│\x1b[0m  `);
  });

  it('omits the short reset and divider when no account has a short window', () => {
    const lines = panelRows(plain([chatgpt('pro', [week(40, 120), astra(12, 72)])]), 'Accounts');
    expect(lines[0]).toMatch(/ChatGPT +Week +Resets in +gpt-6-astra +Burn/);
    expect(lines.join('')).not.toContain('│');
  });

  it('tightens column gaps to keep both bars, resets and notes on one line', () => {
    const rows = [claude('work', [session(79, 1.5), week(46, 32), fable(61, 32)])];
    const output = renderOverview(rows, now, { width: 106, color: 'none' });
    const lines = panelRows(output, 'Accounts');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatch(/████░ +79 % +1h 30m +│ +█████░░░░░ +46 % +1d 8h +61 % +54 % +needs 1.7 %\/h · Fable first/);
  });

  it('keeps an account waiting for its 5h window in place and recommends the next one', () => {
    const output = plain([
      claude('soon', [session(100, 2.5), week(78, 22), fable(100, 22)]),
      claude('later', [session(0, null), week(79, 96), fable(100, 96)]),
    ]);
    expect(panelRows(output, 'Use now')[0]).toMatch(/★ Claude +Switch to +later +21 % lapses in 4d 0h · 5h 100 % free · back to soon in 2h 30m/);
    const lines = panelRows(output, 'Accounts');
    expect(lines[1]).toMatch(/^ {2}‖ soon +█████ 100 %/);
    expect(lines[1]).toContain('5h back in 2h 30m');
    expect(lines[2]).toMatch(/^ {2}★ later/);
  });

  it.each([179, 180])('shows unused allowance when the 5h window reopens at minute %i and the week resets at 179', (minute) => {
    const output = plain([
      claude('blocked', [session(100, minute / 60), week(66, 179 / 60), fable(10, 179 / 60)]),
      claude('spare', [week(54, 92), fable(10, 92)]),
    ]);
    expect(output).toMatch(/‖ blocked .*2h 59m +10 % +34 % +will lapse unused · 5h back/);
    expect(output).not.toContain('needs');
    expect(output).not.toContain('back to blocked');
    expect(output).toMatch(/★ spare .*Fable first/);
  });

  it('distinguishes a few usable seconds from no time and suggests the next useful switch', () => {
    const output = plain([
      claude('brief', [session(100, 3 - 15 / 3600), week(66, 3), fable(10, 3)]),
      claude('soon', [session(100, 3), week(66, 5), fable(100, 5)]),
      claude('spare', [week(54, 92), fable(10, 92)]),
    ]);
    expect(output).toMatch(/brief .*34 % +<1m to use it/);
    expect(output).not.toMatch(/brief .*needs|will lapse unused/);
    expect(output).toContain('back to soon in 3h 0m');
    expect(output).toContain('5h back in 3h 0m · needs 17.0 %/h');
    expect(output).toMatch(/★ spare .*Fable first/);
  });

  it('still computes the pace and suggests switching with exactly one full minute to spend', () => {
    const output = plain([claude('soon', [session(100, 179 / 60), week(99, 3)]), claude('spare', [week(54, 92)])]);
    expect(output).toContain('back to soon in 2h 59m');
    expect(output).toContain('needs 60.0 %/h');
  });

  it('counts time still usable on a low session without suggesting a return after the deadline', () => {
    const output = plain([claude('low', [session(93, 3), week(66, 3)]), claude('spare', [week(54, 92)])]);
    expect(output).toContain('5h 7 % left · needs 11.3 %/h');
    expect(output).not.toContain('back to low');
  });

  it('does not guess how much time is usable when the full session has no reset time', () => {
    const output = plain([claude('unknown', [session(100, null), week(66, 3)])]);
    expect(output).toContain('5h used up');
    expect(output).not.toMatch(/needs|will lapse unused/);
  });

  it('marks an account with under 10 % of its 5h window left as waiting', () => {
    const output = plain([claude('low', [session(93, 1), week(50, 20)]), claude('roomy', [session(10, 1), week(50, 40)])]);
    expect(output).toContain('‖ low');
    expect(output).toContain('5h 7 % left');
    expect(output).toMatch(/Switch to +roomy/);
    expect(output).toContain('back to low in 1h 0m');
  });

  it('puts accounts with a used-up weekly limit after the burn order, red at 100 % and dimmed otherwise', () => {
    const usages = [
      claude('out', [session(0, null), week(100, 30), fable(100, 30)]),
      claude('a', [session(10, 2), week(60, 50)]),
      claude('b', [session(10, 2), week(20, 100)]),
    ];
    const lines = panelRows(plain(usages), 'Accounts');
    expect(lines.slice(1, 4).map((line) => line.slice(4, 7))).toEqual(['a  ', 'b  ', 'out']);
    expect(lines[3]).toMatch(/^ {2}✗ out/);
    expect(lines[3]).toContain('week used up · back in 1d 6h');
    const colored = renderOverview(usages, now, { color: 'basic' });
    expect(colored).toContain(`${RED}██████████ 100 %`);
    expect(colored).toContain(`${DIM}░░░░░   0 %`);
  });

  it('prints a weekly limit detail, such as how a Grok pool is split across products', () => {
    const allowance = { ...week(20, 96, 'Week'), detail: 'Grok Build 14 % · Grok Bot 6 %' };
    const output = plain([ok('grok', 'me@example.com', [allowance])]);
    expect(output).toContain(' 20 %');
    expect(output).toContain('Grok Build 14 % · Grok Bot 6 %');
  });

  it('colours how much is left by the pace needed to use it up and names that pace when it is tight', () => {
    const usages = [claude('rush', [session(0, null), week(35, 9)]), claude('tight', [session(0, null), week(30, 40)]), claude('easy', [session(0, null), week(9, 163)])];
    const output = plain(usages);
    expect(output).toContain('needs 7.2 %/h');
    expect(output).toContain('needs 1.8 %/h');
    expect(output).not.toMatch(/easy.*needs/);
    const colored = renderOverview(usages, now, { color: 'basic' });
    expect(colored).toContain(`${RED} 65 %`);
    expect(colored).toContain(`${YELLOW} 70 %`);
  });

  it('suggests each model with room once, on the first account in burn order that has it', () => {
    const output = plain([claude('first', [week(10, 10), fable(0, 10)]), claude('second', [week(10, 50), fable(0, 50)])]);
    expect(output).toMatch(/first .*Fable first/);
    expect(output).not.toMatch(/second .*Fable first/);
  });

  it('shows when a used-up model comes back when that differs from the weekly reset', () => {
    const pro5h: Limit = { label: 'GPT-6 Pro 5h', kind: 'model', percent: 100, resetsAt: at(2), severity: 'critical' };
    const pro: Limit = { label: 'GPT-6 Pro Week', kind: 'model', percent: 40, resetsAt: at(120), severity: 'normal' };
    const output = plain([chatgpt('pro', [week(40, 120, 'Week'), pro5h, pro, astra('blocked', 5)]), claude('max', [week(10, 50), fable(100, 50)])]);
    expect(output).toMatch(/★ pro .*5d 0h +✗ 2h 0m +✗ 5h 0m/);
    expect(output).toMatch(/max .*✗ used/);
    const unknown = plain([chatgpt('x', [week(40, 120, 'Week'), { ...astra('blocked', 0), resetsAt: null }])]);
    expect(unknown).toMatch(/x .*✗ unknown/);
  });

  it('orders by the weekly reset even when the weekly limit has no percent', () => {
    const noPercent: Limit = { ...week(0, 5), percent: null, detail: 'n/a' };
    const output = plain([claude('known', [week(10, 50)]), claude('no-percent', [noPercent])]);
    expect(panelRows(output, 'Use now')[0]).toMatch(/Switch to +no-percent/);
    const lines = panelRows(output, 'Accounts');
    expect(lines[1]).toMatch(/^ {2}★ no-percent/);
    expect(lines[2]).toMatch(/known/);
  });

  it('puts an unknown weekly reset last and says so', () => {
    const output = plain([claude('unknown', [week(30, null)]), claude('known', [week(30, 100)]), claude('also-unknown', [week(30, null)])]);
    const lines = panelRows(output, 'Accounts');
    expect(lines[1]).toMatch(/known/);
    expect(lines[2]).toMatch(/unknown .*unknown .*reset unknown/);
    expect(lines[3]).toMatch(/also-unknown/);
  });

  it('lists accounts without limits and failed accounts last, and a provider whose accounts all failed', () => {
    const output = plain([
      claude('ok', [week(10, 10)]),
      { account: { provider: 'claude', label: 'broken' }, status: 'error', message: 'login expired', hint: 'aiu login claude --name broken' },
      claude('empty', []),
      ...usages.slice(1),
    ]);
    const lines = output.split('\n');
    expect(panelRows(output, 'Use now')).toContain('✗ Grok    no data: every account failed');
    expect(lines.findIndex((line) => line.includes('empty'))).toBeGreaterThan(lines.findIndex((line) => line.includes('★ ok')));
    expect(output).toContain('! broken  login expired — run: aiu login claude --name broken');
    expect(output).toMatch(/ {2}empty {3}no limits reported/);
    expect(panelRows(output, 'Accounts').join('\n')).toContain('    Grok\n  ! main    cookie expired — run: aiu login grok --name main');
  });

  it('shows the detail of a limit without percent', () => {
    const grok: AccountUsage = {
      account: { provider: 'grok', label: 'free' },
      status: 'ok',
      limits: [{ label: '2h', kind: 'session', percent: null, resetsAt: null, severity: 'normal', detail: '15/20 left' }],
    };
    const output = plain([grok, chatgpt('pro', [week(10, 30, 'Week'), astra('available', null)])]);
    expect(output).toContain('15/20 left');
    expect(output).toContain('available');
    expect(output).toMatch(/Grok +2h/);
  });

  it('says "now" for a weekly reset that has already passed', () => {
    const output = plain([claude('x', [week(40, -1)])]);
    expect(output).toContain('60 % lapses now');
    expect(output).not.toContain('in now');
    expect(output).not.toContain('needs');
  });

  it.each([0, -1])('skips model tips on a blocked account whose weekly reset is due or past (%i h)', (reset) => {
    const output = plain([
      claude('blocked', [session(100, 1), week(66, reset), fable(10, reset)]),
      claude('spare', [week(54, 92), fable(10, 92)]),
    ]);
    expect(output).toMatch(/‖ blocked .*now +10 % +34 % +5h back in 1h 0m/);
    expect(output).not.toMatch(/blocked .*Fable first|needs|will lapse unused|back to blocked/);
    expect(output).toMatch(/★ spare .*Fable first/);
  });

  it('says when a provider reports no 5h or weekly limit', () => {
    const output = plain([claude('x', [fable(10, 10)])]);
    expect(output).toContain('✗ Claude  no 5h or weekly limit data to recommend from');
  });

  it('emits ANSI codes only when color is enabled', () => {
    expect(plain(usages)).not.toContain('\x1b[');
    expect(renderOverview(usages, now, { color: 'basic' })).toContain('\x1b[1mUse now\x1b[0m');
  });

  it('prints the palette shades in 24-bit colour', () => {
    const output = renderOverview([claude('x', [week(100, 10)]), claude('y', [week(10, 20)])], now, { color: 'truecolor' });
    expect(TRUECOLOR_PALETTE).toEqual({
      red: '#f26161', green: '#5fcf8a', yellow: '#f2a03d', star: '#f5cf54', cyan: '#63c3d4', dim: '#6c7671',
    });
    expect(output).toContain('\x1b[38;2;108;118;113m╭─');
    expect(output).not.toContain('\x1b[48;');
    expect(output).toContain('\x1b[38;2;242;97;97m██████████ 100 %');
    expect(output).toContain('\x1b[38;2;95;207;138m█░░░░░░░░░  10 %');
    expect(output).toContain('\x1b[38;2;245;207;84m★');
    expect(output).not.toMatch(/\x1b\[3[1-7]m/);
  });

  it('wraps long labels and model details without losing their values or breaking the frame', () => {
    const label = 'long-account-name@example.com';
    const rows = [claude(label, [session(48, 1), week(23, 12), fable(50, 12)])];
    const output = renderOverview(rows, now, { width: 48, color: 'none' });
    expect(output.split('\n').filter(Boolean).every((line) => line.length === 48)).toBe(true);
    expect(output).toContain(label);
    expect(output).toMatch(/5h +48 % +Resets in 1h 0m/);
    expect(output).toMatch(/Week +[█░]+ +23 % +Resets in 12h 0m/);
    expect(output).toMatch(/Fable +50 %/);
    expect(output).toMatch(/Burn +77 %/);
    expect(output).not.toContain('\x1b');
  });

  it('drops the weekly bar before wrapping a countdown away from its limit', () => {
    const rows = [claude('work', [session(48, 1.5), week(23, 12.5)])];
    const output = renderOverview(rows, now, { width: 37, color: 'none' });
    expect(output).toMatch(/5h +48 % Resets in 1h 30m/);
    expect(output).toMatch(/Week +23 % Resets in 12h 30m/);
  });

  it('keeps each mixed allowance period and its reset on one line at the minimum picker width', () => {
    const rows = [
      ok('grok', 'cli', [week(20, 14.5, 'Month')]),
      ok('grok', 'web', [week(12, 15.5, 'Week')]),
      claude('work', [session(48, 1.5), week(23, 12.5)]),
    ];
    const output = renderOverview(rows, now, { width: 37, color: 'none' });
    expect(output).toMatch(/Month +20 % Resets in 14h 30m/);
    expect(output).toMatch(/Week +12 % Resets in 15h 30m/);
  });

  it('leaves a login command wider than the frame on one copyable line', () => {
    const hint = "GROK_HOME='/work/Team Grok/profile with spaces' grok login";
    const rows = [usageBuilders(now).failed('grok', 'work', 'Login expired', hint)];
    const output = renderOverview(rows, now, { color: 'none', width: 48 });
    expect(output).toContain('Login expired');
    expect(output).toContain('see command 1 below');
    expect(output.split('\n').at(-1)).toBe(hint);
  });
});

describe('renderTools', () => {
  const tools: ToolStatus[] = [
    { id: 'claude', installed: '2.1.330', latest: '2.1.341', updateAvailable: true },
    { id: 'codex', installed: '0.171.0', latest: null, updateAvailable: false },
    { id: 'grok', installed: '1.0.89', latest: '1.0.89', updateAvailable: false },
  ];
  const current = tools.map((tool) => ({ ...tool, latest: tool.installed, updateAvailable: false }));

  it('lists each tool with its installed version and what is newer', () => {
    const output = renderTools(tools, { color: 'none' });
    expect(output).toMatch(/^╭─ Tools .*1 update · aiu update ─╮/);
    expect(panelRows(output, 'Tools')).toEqual([
      'claude   2.1.330  → 2.1.341',
      'codex    0.171.0',
      'grok     1.0.89   ✓ latest',
    ]);
  });

  it('drops the update hint when nothing is outdated', () => {
    expect(renderTools(current, { color: 'none' })).toMatch(/^╭─ Tools ─+╮/);
  });

  it('is empty without tools', () => {
    expect(renderTools([], { color: 'none' })).toBe('');
  });

  it('colours the newer version yellow, the up-to-date mark green and the command cyan', () => {
    const colored = renderTools(tools, { color: 'basic' });
    expect(colored).toContain('\x1b[1mTools\x1b[0m');
    expect(colored).toContain('\x1b[33m→ 2.1.341\x1b[0m');
    expect(colored).toContain('\x1b[32m✓ latest\x1b[0m');
    expect(colored).toContain('\x1b[36maiu update\x1b[0m');
  });

  it('follows the accounts in the overview, after a blank line', () => {
    const output = renderOverview(usages, now, { color: 'none', tools });
    expect(output).toMatch(/╰─+╯\n\n╭─ Tools /);
    expect(panelRows(output, 'Tools')).toEqual(panelRows(renderTools(tools, { color: 'none' }), 'Tools'));
    expect(renderOverview(usages, now, { color: 'none', tools: [] })).toBe(renderOverview(usages, now, { color: 'none' }));
  });

  it('is part of the JSON output', () => {
    expect(JSON.parse(renderJson(usages, now, tools)).tools).toEqual(tools);
    expect(JSON.parse(renderJson(usages, now)).tools).toEqual([]);
  });
});

describe('renderUpdateOutcome', () => {
  it('colours a failure red and a success green', () => {
    expect(renderUpdateOutcome({ id: 'grok', status: 'failed', version: '1.0.89', reason: 'boom' }, { color: 'basic' })).toContain('\x1b[31m! failed: boom\x1b[0m');
    expect(renderUpdateOutcome({ id: 'grok', status: 'updated', from: '1.0.89', to: '1.0.92' }, { color: 'basic' })).toContain('\x1b[32m✓ updated\x1b[0m');
  });
});

describe('renderJson with shared limits', () => {
  const row = usageBuilders(now).ok('claude', 'work', []);
  const account = (usage: AccountUsage) => JSON.parse(renderJson([usage], now)).accounts[0];

  it('marks limits that could not be renewed', () => {
    expect(account({ ...row, fetchedAt: now, stale: 'Claude usage HTTP 429' } as AccountUsage))
      .toMatchObject({ stale: 'Claude usage HTTP 429', fetchedAt: now.toISOString() });
  });

  it('adds nothing to limits that are only shared', () => {
    const shared = account({ ...row, fetchedAt: now } as AccountUsage);
    expect(shared).not.toHaveProperty('stale');
    expect(shared).not.toHaveProperty('fetchedAt');
  });
});

describe('the end of a login', () => {
  const { at, failed, ok, week } = usageBuilders(now);
  const DAY = 24;
  const row = (hours: number, percent = 30) => ({ ...ok('claude', 'work', [week(percent, 48)]), loginEndsAt: at(hours) });
  const print = (usage: AccountUsage, cliLoginEnds?: ReadonlyMap<string, Date>) =>
    renderOverview([usage], now, { color: 'none', cliLoginEnds });

  it.each([
    [7 * DAY, 'usage login ends within 7d 0h'],
    [5, 'usage login ends within 5h 0m'],
    [0, 'usage login may have ended'],
    [-5, 'usage login may have ended'],
  ])('is noted in its last week (%i hours before)', (hours, note) => {
    expect(print(row(hours))).toContain(note);
  });

  it('is left out while it is more than a week away', () => {
    expect(print(row(7 * DAY + 1))).not.toContain('login ends');
  });

  it('is noted beside a used-up week and separately for the CLI', () => {
    const output = print(row(30, 100), new Map([['claude/work', at(50)]]));
    expect(output).toMatch(/back in 2d 0h · usage login ends within 1d 6h · CLI login ends within 2d 2h/);
  });

  it.each([
    ['whose usage login has expired', { ...failed('claude', 'work', 'Login expired'), hint: 'aiu login claude --name work' },
      'CLI login ends within 2d 2h · Login expired — run: aiu login claude --name work'],
    ['without limits', ok('claude', 'work', []), 'CLI login ends within 2d 2h · no limits reported'],
  ])('is noted for the CLI on an account %s', (_name, usage, text) => {
    expect(print(usage, new Map([['claude/work', at(50)]]))).toContain(text);
    expect(print(usage, new Map([['claude/work', at(30 * DAY)]]))).not.toContain('CLI login');
  });

  it('is always in the JSON output', () => {
    const [account] = JSON.parse(renderJson([row(30 * DAY)], now, [], undefined, new Map([['claude/work', at(1)]]))).accounts;
    expect(account).toMatchObject({ loginEndsAt: at(30 * DAY).toISOString(), cliLoginEndsAt: at(1).toISOString() });
  });

  it('is reported for the CLI even when the usage login has expired', () => {
    const expired = failed('claude', 'work', 'Login expired');
    const [account] = JSON.parse(renderJson([expired], now, [], undefined, new Map([['claude/work', at(1)]]))).accounts;
    expect(account.cliLoginEndsAt).toBe(at(1).toISOString());
  });
});

describe('picker refresh status', () => {
  const { ok, session, week } = usageBuilders(now);
  const rows = [ok('claude', 'work', [session(12, 3), week(30, 48)]), ok('chatgpt', 'pro', [week(23, 12)])];
  const fresh: RefreshStatus = { ageMs: 24_000, nextMs: 36_000, failed: false };
  const failed: RefreshStatus = { ageMs: 192_000, nextMs: 48_000, failed: true };
  const frame = (width: number, status?: RefreshStatus, color: ColorMode = 'none'): string[] =>
    renderPicker(layoutOverview(rows, now, { width }).panels, color, width, 40, undefined, status).map(({ text }) => text);

  it.each([
    [24_000, '24s'], [59_999, '59s'], [192_000, '3m 12s'], [3_900_000, '1h 5m'], [0, '0s'], [-5, '0s'],
  ])('formats %i ms as %s', (ms, text) => {
    expect(formatElapsed(ms)).toBe(text);
  });

  it('shows the age of the data and the countdown in the top border of the first panel', () => {
    const lines = frame(200, fresh);
    expect(lines[0]).toMatch(/^╭─ Use now ─+ Updated 24s ago · refresh in 36s ─╮$/);
    expect(lines.filter((line) => line.includes('Updated'))).toHaveLength(1);
    expect(lines.join('\n')).toContain('✓ active  ★ recommended ─╮');
  });

  it('says so while a load is running, and after one failed', () => {
    expect(frame(200, { ...fresh, nextMs: null })[0]).toMatch(/─ Refreshing… ─╮$/);
    expect(frame(200, failed)[0]).toMatch(/─ Refresh failed · data 3m 12s old · retry in 48s ─╮$/);
  });

  it('floors the age and rounds the countdown up', () => {
    expect(frame(200, { ageMs: 24_999, nextMs: 300, failed: false })[0]).toContain('Updated 24s ago · refresh in 1s');
  });

  it('shortens the status in a narrow frame and drops it when even that does not fit', () => {
    expect(frame(44, fresh)[0]).toMatch(/^╭─ Use now ─+ 24s old · next 36s ─╮$/);
    expect(frame(44, failed)[0]).toMatch(/^╭─ Use now ─+ failed · 3m 12s old ─╮$/);
    expect(frame(20, fresh)[0]).toBe(frame(20)[0]);
  });

  it.each([200, 44, 20])('never changes the frame at width %i', (width) => {
    const plain = frame(width);
    for (const status of [fresh, failed, { ...fresh, nextMs: null }]) {
      const lines = frame(width, status);
      expect(lines.map((line) => line.length)).toEqual(plain.map((line) => line.length));
      expect(lines.slice(1)).toEqual(plain.slice(1));
    }
  });

  it('dims the normal status and colours a running or failed load', () => {
    const dim = '\x1b[2m';
    expect(frame(200, fresh, 'basic')[0]).toContain(`${dim}Updated 24s ago · refresh in 36s\x1b[0m`);
    expect(frame(200, { ...fresh, nextMs: null }, 'basic')[0]).toContain('\x1b[36mRefreshing…\x1b[0m');
    expect(frame(200, failed, 'basic')[0]).toContain(`\x1b[33mRefresh failed\x1b[0m${dim} · data 3m 12s old · retry in 48s\x1b[0m`);
    expect(frame(44, failed, 'basic')[0]).toContain(`\x1b[33mfailed\x1b[0m${dim} · 3m 12s old\x1b[0m`);
  });
});
