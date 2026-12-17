/** Offline layout study. Only the five example accounts can be selected. */
import type { ReadStream, WriteStream } from 'node:tty';
import { stripVTControlCharacters } from 'node:util';
import { runPicker } from '../src/picker.ts';
import { findKind, isUsedUp, modelName, percentLeft, recommend } from '../src/recommend.ts';
import { colorMode, formatCountdown, layoutOverview } from '../src/render.ts';
import { accountId, type Limit } from '../src/types.ts';
import { EXAMPLES, NOW } from './readme-examples.ts';

const example = EXAMPLES.find(({ interactive }) => interactive)!;
const tools = EXAMPLES.find(({ tools }) => tools)!.tools!;
const { lines, recommended } = layoutOverview(example.usages, NOW, {});
const rows = lines.flatMap(({ id }) => {
  if (!id) return [];
  const usage = example.usages.find((entry) => accountId(entry.account) === id);
  if (usage?.status !== 'ok') return [];
  const { provider, label } = usage.account;
  return [{
    id, provider, label,
    name: { claude: 'Claude', chatgpt: 'ChatGPT', grok: 'Grok' }[provider],
    session: findKind(usage, 'session'),
    week: findKind(usage, 'weekly')!,
    model: findKind(usage, 'model'),
  }];
});
const advice = recommend(example.usages, NOW);
const initialSelection = rows.findIndex(({ id }) => recommended.has(id) && !example.activeIds.includes(id));

// Keep foreground resets independent of the selected row's background.
const colors = {
  text: '239;245;252', muted: '168;186;202', line: '83;104;125', cyan: '105;221;247',
  green: '86;216;165', red: '255;116;127', amber: '255;180;95', gold: '255;211;99',
};
const ink = (text: string, color: keyof typeof colors, bold = false) =>
  `\x1b[${bold ? '1;' : ''}38;2;${colors[color]}m${text}\x1b[22;38;2;${colors.text}m`;
const muted = (text: string) => ink(text, 'muted');
const title = (text: string) => ink(text, 'cyan', true);
const star = ink('★', 'gold');
const check = ink('✓', 'green');
const cross = ink('✗', 'red');
const length = (text: string) => stripVTControlCharacters(text).length;
const pad = (text: string, width: number) => text + ' '.repeat(Math.max(0, width - length(text)));
const background = '\x1b[48;2;14;21;30m';

function meter(limit: Limit | undefined, size: number): string {
  if (limit?.percent == null) return muted('—');
  const used = Math.round(limit.percent * size / 100);
  const color = { normal: 'green', warning: 'amber', critical: 'red' } as const;
  const bar = ink('█'.repeat(used), color[limit.severity]) + ink('░'.repeat(size - used), 'line');
  return (size ? bar + ' ' : '') + ink(`${limit.percent}%`.padStart(4), color[limit.severity], true);
}

function detail({ week, model, id }: typeof rows[number], wide: boolean): string {
  if (model) {
    const name = modelName(model.label);
    if (isUsedUp(model)) return muted(name) + ink(wide ? ' ✗ used' : ' ✗', 'red');
    const first = advice.plan.some(({ steps }) => steps.find((step) => step.premium.includes(name))?.accountId === id);
    return muted(name) + ink(` ${model.percent}%`, 'green') + (first ? title(' first') : '');
  }
  return muted((week.detail ?? '').replaceAll('Grok ', '').replaceAll(' %', '%').replace(' · ', wide ? ' · ' : ' '));
}

function render(width: number, selected: number, active: Set<string>, notice: string): string[] {
  const wide = width >= 106;
  const inside = width - 4;
  const across = (items: string[]) => items.map((item, index) =>
    index === items.length - 1 ? item : pad(item, Math.floor(inside / items.length)),
  ).join('');
  const frame = (name: string, body: string[], hint = '') => {
    const edge = (text: string) => ink(text, name === 'Accounts' ? 'cyan' : 'line');
    const start = edge('╭─') + title(` ${name} `);
    const end = hint ? ` ${hint} ` + edge('─╮') : edge('╮');
    return [
      start + edge('─'.repeat(width - length(start + end))) + end,
      ...body.map((text) => edge('│') + ' ' + pad(text, inside) + ' ' + edge('│')),
      edge('╰' + '─'.repeat(width - 2) + '╯'),
    ];
  };

  const useNow = advice.providers.map(({ accountId, availableAccountId, availableAt }) => {
    const row = rows.find(({ id }) => id === (accountId ?? availableAccountId))!;
    const service = (accountId ? star : cross) + ink(' ' + row.name, 'text', true);
    const action = accountId
      ? active.has(accountId) ? muted('Keep using') : title('Switch to')
      : ink('Week full', 'red');
    const label = accountId ? ink(row.label, 'text', true) : muted(row.label);
    const status = accountId
      ? ink(`${percentLeft(row.week)}% left`, 'green') + muted(` · Resets in ${formatCountdown(row.week.resetsAt, NOW)}`)
      : muted(`Back in ${formatCountdown(availableAt ?? null, NOW)}`);
    return pad(service, wide ? 14 : 11) + pad(action, wide ? 15 : 12) + pad(label, wide ? 24 : 18) + status;
  });

  const widths = wide ? [10, 25, 13, 18, 6, 11] : [8, 22, 5, 10, 5, 9];
  const columns = (...cells: string[]) => cells.map((cell, i) => pad(cell, widths[i] ?? 0)).join('');
  const header = columns('Service', wide ? '      Account' : '    Account', wide ? '5h used' : '5h', 'Week used',
    'Left', wide ? 'Resets in' : 'Reset', 'Details');
  const accounts = rows.map((row, i) => {
    const focus = selected === i;
    const full = isUsedUp(row.week);
    const marks = [focus ? title('❯') : ' ', active.has(row.id) ? check : ' ', recommended.has(row.id) ? star : full ? cross : ' '];
    const account = marks.join(wide ? ' ' : '') + ' ' + ink(row.label, full ? 'muted' : 'text', recommended.has(row.id));
    const text = columns(
      rows[i - 1]?.provider === row.provider ? '' : ink(row.name, 'text', true),
      account, meter(row.session, wide ? 5 : 0), meter(row.week, wide ? 10 : 3),
      full ? muted('  —') : ink(`${percentLeft(row.week)}%`.padStart(3), 'green'),
      formatCountdown(row.week.resetsAt, NOW), detail(row, wide),
    );
    return focus ? '\x1b[48;2;22;55;71m' + pad(text, inside) + background : text;
  });

  const versions = tools.map(({ id, installed, latest, updateAvailable }) =>
    ink(id, 'text', true) + muted(` ${installed} `) + (updateAvailable ? ink(`→ ${latest}`, 'amber') : check + muted(' latest')),
  );
  const updates = tools.filter((tool) => tool.updateAvailable).length;
  const hint = ink(`${updates} updates`, 'amber') + muted(' · ') + title('aiu update');
  const legend = `${check} Active   ${star} Recommended   ${cross} Limit reached`;
  const key = (label: string) => '\x1b[48;2;32;55;70m' + title(` ${label} `) + background;
  const controls = `${key('↑↓')} Move  ${key('Enter')} Switch  ${key('R')} Reauthorize`;
  const quit = `${key('Esc')} Cancel  ${key('Q')} Quit`;
  const split = (left: string, right: string) => pad(left, width - length(right)) + right;
  return [
    split(title('▂▄▆ aiu') + muted(' / ') + ink('Overview', 'text', true) + muted(' · Demo'), legend), '',
    ...frame('Use now', useNow), '',
    ...frame('Accounts', [muted(header), ...accounts]), '',
    ...frame('Tools', [across(versions)], hint), muted(notice),
    split(controls, quit),
  ];
}

export async function runPrototype({ input, output }: { input: ReadStream; output: WriteStream }): Promise<void> {
  const active = new Set(example.activeIds);
  let selected = initialSelection;
  let notice = '';
  const interactive = input.isTTY && output.isTTY;
  const small = () => output.isTTY && (output.columns < 80 || (interactive && output.rows < 22));
  const draw = () => {
    const width = Math.min((output.columns || 113) - 1, 112);
    const prompt = interactive ? 'Enlarge to 80×22 or press Esc' : 'Enlarge to 80 columns';
    const frame = small() ? [prompt.slice(0, width)] : render(width, selected, active, notice);
    const lines = colorMode(output, process.env) === 'none' ? frame.map(stripVTControlCharacters)
      : frame.map((line) => background + `\x1b[38;2;${colors.text}m` + pad(line, width) + '\x1b[0m');
    output.write(interactive ? `\x1b[H\x1b[2K${lines.join('\n\x1b[2K')}\x1b[J` : lines.join('\n') + '\n');
  };
  if (!interactive) return draw();

  await runPicker(input, output, draw, (key) => {
    if (small()) return;
    const row = rows[selected]!;
    notice = '';
    if (key.name === 'up') selected = (selected + rows.length - 1) % rows.length;
    else if (key.name === 'down') selected = (selected + 1) % rows.length;
    else if (key.name === 'return' || key.name === 'enter') {
      for (const other of rows) if (other.provider === row.provider) active.delete(other.id);
      active.add(row.id);
      notice = `Demo: switched to ${row.id}.`;
    } else if (key.name === 'r' && !key.ctrl && !key.meta) notice = `Demo: would reauthorize ${row.id}.`;
    else return;
    draw();
  });
}

if (import.meta.main) await runPrototype({ input: process.stdin, output: process.stdout });
