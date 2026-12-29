import { emitKeypressEvents, type Key } from 'node:readline';
import { PassThrough } from 'node:stream';
import type { ReadStream, WriteStream } from 'node:tty';
import { stripVTControlCharacters } from 'node:util';
import { layoutOverview, PROVIDER_NAMES, renderPicker, type ColorMode, type RefreshStatus } from './render.ts';
import type { ToolStatus } from './tools.ts';
import { accountId, needsLogin, type AccountUsage, type ProviderId } from './types.ts';

const OPEN = '\x1b[?1049h\x1b[?25l';
const CLOSE = '\x1b[0m\x1b[?25h\x1b[?1049l';
const MOVE = '  ↑↓ Move';
const QUIT = '  Q Quit';
const ADD = '  A Add';
const RENEW_AND_SWITCH = '  Enter Reauthorize & switch';
const REFRESH = '  Space Refresh';
/** What the digit keys type on a Czech keyboard without Shift. */
const CZECH_DIGITS = ['+', 'ě', 'š'];
const TICK_MS = 1_000;
/** A held Space repeats many times a second. Limits this fresh would not differ, so spare the services. */
const MIN_RELOAD_GAP_MS = 2_000;

/** What a load returns: the rows to show and how fresh they are. */
export interface PickerData {
  usages: AccountUsage[];
  activeIds: ReadonlySet<string>;
  manualLogins?: ReadonlyMap<string, string>;
  /** When the oldest row was fetched. */
  updatedAt: Date;
  /** When the limits were last requested. Earlier rows mean that request failed for them. */
  checkedAt: Date;
  /** Whether the rows are older than the provider would give now. Unset: rows older than the request are. */
  failed?: boolean;
  /** Why some rows were left alone; shown once above the controls. */
  failure?: string;
}

/** Keeps an open picker current: it loads again one interval after the last request, and on Space. */
export interface LiveRefresh {
  intervalMs: number;
  now: () => Date;
  updatedAt: Date;
  checkedAt: Date;
  failed?: boolean;
  /** Why the rows it opens with are old; the next successful load takes it away. */
  failure?: string;
  /** Must not reject. The signal aborts when the picker closes; the result is then ignored. `manual` is Space. */
  load: (signal: AbortSignal, manual?: boolean) => Promise<PickerData>;
}

interface PickerOptions {
  input?: ReadStream;
  output?: WriteStream;
  tools?: ToolStatus[];
  selectedId?: string;
  notice?: string;
  manualLogins?: ReadonlyMap<string, string>;
  live?: LiveRefresh;
  /** Services A can add an account for. With any, the picker also opens without accounts. */
  addable?: readonly ProviderId[];
}

export interface AccountAction {
  action: 'switch' | 'reauthorize';
  id: string;
}

export interface AddAction {
  action: 'add';
  provider: ProviderId;
  /** The selected row, to come back to when nothing is added. */
  id?: string;
}

export type PickerAction = AccountAction | AddAction;

/** Notices come from providers and the network: keep them on one line and free of control codes. */
const clean = (text: string): string => stripVTControlCharacters(text).replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ').trim();

interface ControlsContext {
  /** No account at all, so there is nothing to move between. */
  empty: boolean;
  active: boolean;
  manualLogin: string | undefined;
  width: number;
  live: boolean;
  canAdd: boolean;
}

function controls(usage: AccountUsage | undefined, { empty, active, manualLogin, width, live, canAdd }: ControlsContext): string[] {
  // Space works without its hint, so the hint only takes room a line already has.
  const finish = (line: string) => line + (live && line.length + REFRESH.length + QUIT.length <= width ? REFRESH : '') + QUIT;
  const add = canAdd ? ADD : '';
  if (!usage) return [finish((empty ? '' : MOVE) + add)];
  const login = manualLogin ? '  Enter Show login command' : RENEW_AND_SWITCH;
  const left = MOVE + (needsLogin(usage) ? login : active ? '  ✓ Already active' : '  Enter Switch');
  const actions = (manualLogin ? '' : '  R Reauthorize') + add;
  if (left.length + actions.length + QUIT.length > width) return [left, finish(actions)];
  return [finish(left + actions)];
}

/** Replaces the controls while the user picks the service of a new account. */
function serviceChoice(services: readonly ProviderId[], width: number): string[] {
  const parts = ['  Add account:', ...services.map((id, index) => `  ${index + 1} ${PROVIDER_NAMES[id]}`), '  Esc Back'];
  return parts.reduce<string[]>((lines, part) => {
    const last = lines.at(-1);
    return last !== undefined && last.length + part.length <= width ? [...lines.slice(0, -1), last + part] : [...lines, part];
  }, []);
}

/** Resume after reauthorization, otherwise preselect a recommendation or wait for an arrow key. */
export async function pickAccount(
  usages: AccountUsage[],
  activeIds: ReadonlySet<string>,
  now: Date,
  color: ColorMode,
  { input = process.stdin, output = process.stdout, tools, selectedId, notice, manualLogins, live, addable = [] }: PickerOptions = {},
): Promise<PickerAction | null> {
  let data: PickerData = {
    usages, activeIds, manualLogins, updatedAt: live?.updatedAt ?? now, checkedAt: live?.checkedAt ?? now, failed: live?.failed,
  };
  const columns = () => (output.columns || 80) - 1;
  let width = columns();
  /** Everything the frame derives from the data: rebuilt when the data, the width or the time changes. */
  const build = () => {
    // Wrapping a shell command can lose spaces inside a quoted path. Print it after Enter instead.
    const rows = data.usages.map((row) =>
      row.status === 'error' && row.loginRequired && data.manualLogins?.has(accountId(row.account))
        ? { ...row, hint: undefined }
        : row,
    );
    const { panels, choices, recommended } = layoutOverview(rows, live?.now() ?? now, { activeIds: data.activeIds, tools, width });
    const next = choices.findIndex((id) => recommended.has(id) && !data.activeIds.has(id));
    const initial = next >= 0 ? next : choices.findIndex((id) => recommended.has(id));
    const status = !choices.length ? `No accounts yet.${addable.length ? ' Press A to add one.' : ''}`
      : initial < 0 ? 'No recommendation. Use ↑↓ to pick.'
        : next < 0 ? 'All recommendations already active.' : '';
    const byId = new Map(data.usages.map((usage) => [accountId(usage.account), usage]));
    return { panels, choices, byId, initial, status };
  };
  let view = build();
  if (view.choices.length === 0 && !addable.length) return null;
  if (!input.isTTY || !output.isTTY) throw new Error('Interactive switching requires a terminal. Use aiu switch <provider>/<label>.');

  let selected = view.choices.findIndex((id) => id === selectedId);
  if (selected < 0) selected = view.initial;
  /** Keep the cursor on its account, wherever the new rows put it. */
  const rebuild = () => {
    const id = view.choices[selected];
    view = build();
    const kept = view.choices.findIndex((choice) => choice === id);
    selected = kept >= 0 ? kept : view.initial;
  };

  let message = clean(notice ?? live?.failure ?? '');
  let messageFromLoad = !notice && !!live?.failure;
  const clearMessage = () => {
    message = '';
    messageFromLoad = false;
  };
  /** The footer offers the services for a new account. */
  let choosingService = false;
  let loading = false;
  const closed = new AbortController();
  const dueAt = () => data.checkedAt.getTime() + (live?.intervalMs ?? 0);
  const refreshStatus = (): RefreshStatus | undefined => {
    // Without rows there is no age to show, and the border belongs to the tools.
    if (!live || !view.choices.length) return undefined;
    const at = live.now().getTime();
    return { ageMs: at - data.updatedAt.getTime(), nextMs: loading ? null : dueAt() - at, failed: data.failed ?? data.updatedAt < data.checkedAt };
  };

  const small = () => (output.columns || 80) <= MOVE.length + RENEW_AND_SWITCH.length || (output.rows || 24) < 8;
  let start = 0;
  let offset = 0;
  let maxOffset = 0;
  let painted: string[] = [];
  /**
   * A key or a resize repaints the screen. The timer and a finished load rewrite only the lines that
   * changed, so the countdown does not redraw the whole screen every second.
   */
  const draw = (changedOnly = false) => {
    if (small()) {
      if (!changedOnly) output.write('\x1b[HEnlarge terminal or press Esc\x1b[J');
      painted = [];
      return;
    }
    if (columns() !== width) {
      width = columns();
      offset = 0;
      rebuild();
    }
    const id = view.choices[selected];
    const feedback = message.length > width ? message.slice(0, width - 1) + '…' : message || (choosingService ? '' : view.status);
    const footer = choosingService ? serviceChoice(addable, width) : controls(view.byId.get(id), {
      empty: !view.choices.length,
      active: data.activeIds.has(id),
      manualLogin: data.manualLogins?.get(id),
      width,
      live: !!live,
      canAdd: addable.length > 0,
    });
    let height = (output.rows || 24) - footer.length - 1;
    const body = renderPicker(view.panels, color, width, height, id, refreshStatus());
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
    else if (selected === view.choices.length - 1) start = focus - 2;
    start = Math.max(0, Math.min(start, body.length - height));
    start = Math.min(focus, Math.max(start, end - height));
    const visible = [...body.slice(start, start + height).map((line) => line.text), ...footer];
    if (!changedOnly || visible.length !== painted.length) {
      output.write(`\x1b[H\x1b[2K${visible.join('\n\x1b[2K')}\x1b[J`);
    } else {
      const changed = visible.flatMap((line, row) => (line === painted[row] ? [] : [`\x1b[${row + 1};1H\x1b[2K${line}`]));
      if (changed.length) output.write(changed.join(''));
    }
    painted = visible;
  };

  const refresh = (manual = false) => {
    if (!live || loading) return;
    loading = true;
    draw(true);
    // The contract says load never rejects. If it does, keep the rows and count it as a failed request.
    const failed = (error: unknown): PickerData => ({
      ...data, checkedAt: live.now(), failed: true, failure: `Could not refresh: ${error instanceof Error ? error.message : String(error)}`,
    });
    void live.load(closed.signal, manual).catch(failed).then((next) => {
      if (closed.signal.aborted) return;
      loading = false;
      data = next;
      if (next.failure) message = clean(next.failure);
      else if (messageFromLoad) message = '';
      messageFromLoad = !!next.failure;
      rebuild();
      draw(true);
    });
  };
  const tick = () => {
    if (live && !loading && live.now().getTime() >= dueAt()) refresh();
    else draw(true);
  };

  return runPicker(input, output, draw, (key) => {
    const plain = !key.ctrl && !key.meta;
    const id = view.choices[selected];
    // A screen too small for the choice asks for Esc to quit, so there it does.
    if (key.name === 'escape' && choosingService && !small()) {
      choosingService = false;
      return draw();
    }
    if (key.name === 'escape' || (plain && key.name === 'q')) return null;
    if (small()) return;
    if (choosingService) {
      const provider = plain ? addable[CZECH_DIGITS.indexOf(key.sequence ?? '')] ?? addable[Number(key.name) - 1] : undefined;
      return provider && { action: 'add', provider, id };
    }
    if (plain && key.name === 'a' && addable.length) {
      if (addable.length === 1) return { action: 'add', provider: addable[0]!, id };
      choosingService = true;
      clearMessage();
      return draw();
    }
    if (live && key.name === 'space' && plain) {
      if (live.now().getTime() - data.checkedAt.getTime() >= MIN_RELOAD_GAP_MS) refresh(true);
      return;
    }
    if (id && (key.name === 'return' || key.name === 'enter')) return { action: 'switch', id };
    if (id && plain && key.name === 'r' && !data.manualLogins?.has(id)) return { action: 'reauthorize', id };
    if (key.name !== 'up' && key.name !== 'down') return;
    const direction = key.name === 'up' ? -1 : 1;
    if (offset + direction >= 0 && offset + direction <= maxOffset) {
      offset += direction;
    } else if (view.choices.length) {
      offset = 0;
      selected = direction < 0
        ? (selected <= 0 ? view.choices.length - 1 : selected - 1)
        : (selected + 1) % view.choices.length;
    }
    clearMessage();
    draw();
  }, live && { tick, close: () => closed.abort() });
}

/** Restore the terminal on selection, cancellation or end of input. */
async function runPicker(
  input: ReadStream,
  output: WriteStream,
  draw: () => void,
  /** Null quits, undefined keeps the picker open. */
  onKey: (key: Key) => PickerAction | null | void,
  timer?: { tick: () => void; close: () => void },
): Promise<PickerAction | null> {
  const { promise, resolve } = Promise.withResolvers<PickerAction | null>();
  const cancel = () => resolve(null);
  const handleKey = (_text: string, key: Key) => {
    if (key.ctrl && (key.name === 'c' || key.name === 'd')) return cancel();
    const action = onKey(key);
    if (action !== undefined) resolve(action);
  };

  const raw = input.isRaw;
  const flowing = input.readableFlowing;
  // Keep readline's key decoder off stdin so a subsequent CLI login gets the terminal back intact.
  const keys = new PassThrough();
  let interval: NodeJS.Timeout | undefined;
  try {
    emitKeypressEvents(keys);
    keys.on('keypress', handleKey).once('end', cancel);
    input.setRawMode(true);
    input.pipe(keys);
    output.on('resize', draw);
    process.once('SIGINT', cancel).once('SIGTERM', cancel);
    output.write(OPEN);
    draw();
    if (timer) {
      // Data that is already overdue, e.g. after a long reauthorization, loads at once.
      timer.tick();
      interval = setInterval(timer.tick, TICK_MS);
    }
    return await promise;
  } finally {
    clearInterval(interval);
    timer?.close();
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
