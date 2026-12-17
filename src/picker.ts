import { emitKeypressEvents, type Key } from 'node:readline';
import { PassThrough } from 'node:stream';
import type { ReadStream, WriteStream } from 'node:tty';
import { stripVTControlCharacters } from 'node:util';
import { layoutOverview, renderPicker, type ColorMode } from './render.ts';
import type { ToolStatus } from './tools.ts';
import { accountId, needsLogin, type AccountUsage } from './types.ts';

const OPEN = '\x1b[?1049h\x1b[?25l';
const CLOSE = '\x1b[0m\x1b[?25h\x1b[?1049l';
const MOVE = '  ↑↓ Move';
const QUIT = '  Q Quit  Esc Cancel';
const RENEW_AND_SWITCH = '  Enter Reauthorize & switch';

interface PickerOptions {
  input?: ReadStream;
  output?: WriteStream;
  tools?: ToolStatus[];
  selectedId?: string;
  notice?: string;
  manualLogins?: ReadonlyMap<string, string>;
}

export interface PickerAction {
  action: 'switch' | 'reauthorize';
  id: string;
}

function controls(usage: AccountUsage | undefined, active: boolean, manualLogin: string | undefined, width: number): string[] {
  if (!usage) return [MOVE + QUIT];
  const login = manualLogin ? '  Enter Show login command' : RENEW_AND_SWITCH;
  const left = MOVE + (needsLogin(usage) ? login : active ? '  ✓ Already active' : '  Enter Switch');
  const right = (manualLogin ? '' : '  R Reauthorize') + QUIT;
  return left.length + right.length <= width ? [left + right] : [left, right];
}

/** Resume after reauthorization, otherwise preselect a recommendation or wait for an arrow key. */
export async function pickAccount(
  usages: AccountUsage[],
  activeIds: ReadonlySet<string>,
  now: Date,
  color: ColorMode,
  { input = process.stdin, output = process.stdout, tools, selectedId, notice, manualLogins }: PickerOptions = {},
): Promise<PickerAction | null> {
  // Wrapping a shell command can lose spaces inside a quoted path. Print it after Enter instead.
  const rows = usages.map((row) =>
    row.status === 'error' && row.loginRequired && manualLogins?.has(accountId(row.account))
      ? { ...row, hint: undefined }
      : row,
  );
  const columns = () => (output.columns || 80) - 1;
  let width = columns();
  let layout = layoutOverview(rows, now, { activeIds, tools, width });
  const { choices, recommended } = layout;
  if (choices.length === 0) return null;
  if (!input.isTTY || !output.isTTY) throw new Error('Interactive switching requires a terminal. Use aiu switch <provider>/<label>.');

  const byId = new Map(usages.map((usage) => [accountId(usage.account), usage]));
  const next = choices.findIndex((id) => recommended.has(id) && !activeIds.has(id));
  const initial = next >= 0 ? next : choices.findIndex((id) => recommended.has(id));
  const status = initial < 0 ? 'No recommendation. Use ↑↓ to pick.' : next < 0 ? 'All recommendations already active.' : '';
  let selected = choices.findIndex((id) => id === selectedId);
  if (selected < 0) selected = initial;
  let message = stripVTControlCharacters(notice ?? '').replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ').trim();
  const small = () => (output.columns || 80) <= MOVE.length + RENEW_AND_SWITCH.length || (output.rows || 24) < 8;
  let start = 0;
  let offset = 0;
  let maxOffset = 0;
  const draw = () => {
    if (small()) {
      output.write('\x1b[HEnlarge terminal or press Esc\x1b[J');
      return;
    }
    if (columns() !== width) {
      width = columns();
      offset = 0;
      layout = layoutOverview(rows, now, { activeIds, tools, width });
    }
    const id = choices[selected];
    const feedback = message.length > width ? message.slice(0, width - 1) + '…' : message || status;
    const footer = controls(byId.get(id), activeIds.has(id), manualLogins?.get(id), width);
    let height = (output.rows || 24) - footer.length - 1;
    const body = renderPicker(layout.panels, color, width, height, id);
    const showFeedback = !!feedback || body.length <= height;
    if (!showFeedback) height++;
    const focus = id ? body.findIndex((line) => line.id === id) : 0;
    const end = id ? body.findLastIndex((line) => line.id === id) + 1 : 0;
    maxOffset = Math.max(0, end - focus - height);
    offset = Math.min(offset, maxOffset);
    if (maxOffset) {
      const scroll = !offset ? '↓ More' : offset === maxOffset ? '↑ Back' : '↑↓ More';
      footer[0] = footer[0]!.replace(MOVE, '  ' + scroll);
      // At the minimum 38×8 size, the markers and a 64-character label take up to three of five rows.
      body.splice(focus + 3, offset);
    }
    if (showFeedback) footer.unshift(feedback);
    // At the ends, bring the advice or the tools back into view. Always keep the cursor visible.
    if (selected === 0) start = 0;
    else if (selected === choices.length - 1) start = focus - 2;
    start = Math.max(0, Math.min(start, body.length - height));
    start = Math.min(focus, Math.max(start, end - height));
    const visible = [...body.slice(start, start + height).map((line) => line.text), ...footer];
    output.write(`\x1b[H\x1b[2K${visible.join('\n\x1b[2K')}\x1b[J`);
  };
  return runPicker(input, output, draw, (key) => {
    if (small()) return;
    const id = choices[selected];
    if (id && (key.name === 'return' || key.name === 'enter')) return { action: 'switch', id };
    if (id && !key.ctrl && !key.meta && key.name === 'r' && !manualLogins?.has(id)) return { action: 'reauthorize', id };
    if (key.name !== 'up' && key.name !== 'down') return;
    const direction = key.name === 'up' ? -1 : 1;
    if (offset + direction >= 0 && offset + direction <= maxOffset) {
      offset += direction;
    } else {
      offset = 0;
      selected = direction < 0
        ? (selected <= 0 ? choices.length - 1 : selected - 1)
        : (selected + 1) % choices.length;
    }
    message = '';
    draw();
  });
}

/** Restore the terminal on selection, cancellation or end of input. */
async function runPicker(
  input: ReadStream,
  output: WriteStream,
  draw: () => void,
  onKey: (key: Key) => PickerAction | undefined,
): Promise<PickerAction | null> {
  const { promise, resolve } = Promise.withResolvers<PickerAction | null>();
  const cancel = () => resolve(null);
  const handleKey = (_text: string, key: Key) => {
    const plain = !key.ctrl && !key.meta;
    if (key.name === 'escape' || (plain && key.name === 'q') || (key.ctrl && (key.name === 'c' || key.name === 'd'))) return cancel();
    const action = onKey(key);
    if (action) resolve(action);
  };

  const raw = input.isRaw;
  const flowing = input.readableFlowing;
  // Keep readline's key decoder off stdin so a subsequent CLI login gets the terminal back intact.
  const keys = new PassThrough();
  try {
    emitKeypressEvents(keys);
    keys.on('keypress', handleKey).once('end', cancel);
    input.setRawMode(true);
    input.pipe(keys);
    output.on('resize', draw);
    process.once('SIGINT', cancel).once('SIGTERM', cancel);
    output.write(OPEN);
    draw();
    return await promise;
  } finally {
    process.off('SIGINT', cancel).off('SIGTERM', cancel);
    output.off('resize', draw);
    input.unpipe(keys);
    keys.destroy();
    if (flowing) input.resume();
    else input.pause();
    input.setRawMode(raw);
    output.write(CLOSE);
  }
}
