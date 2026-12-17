import {
  byDeadline,
  findKind,
  freesUpAt,
  HOUR_MS,
  isSessionLow,
  isUsedUp,
  latestReset,
  modelName,
  percentLeft,
  recommend,
  unknownUsedUp,
  type ProviderAdvice,
} from './recommend.ts';
import type { ToolStatus, UpdateOutcome } from './tools.ts';
import { accountId, type AccountUsage, type Limit, type ProviderId, type Severity } from './types.ts';

const DAY_MS = 24 * HOUR_MS;
const SESSION_BAR_CELLS = 5;
const WEEK_BAR_CELLS = 10;
// % per hour needed to use up what is left of the weekly limit before it resets.
const PACE_TIGHT = 1.5;
const PACE_CRITICAL = 3;

/** What a piece of text means; how it looks depends on the colour mode (see `paintLine`). */
type Style = 'bold' | 'dim' | 'red' | 'green' | 'yellow' | 'cyan' | 'star';

/**
 * Colour support of the output stream: none, the 8 basic terminal colours (their shades come from the
 * terminal's theme) or 24-bit colour, which shows exactly the shades of the README examples.
 */
export type ColorMode = 'none' | 'basic' | 'truecolor';

const RESET = '\x1b[0m';
const BOLD = '\x1b[1m';

/** The 24-bit shades: an orange rather than a lemon yellow, and a grey for dimmed text. */
export const TRUECOLOR_PALETTE = {
  red: '#f26161',
  green: '#5fcf8a',
  yellow: '#f2a03d',
  star: '#f5cf54',
  cyan: '#63c3d4',
  dim: '#6c7671',
} as const;

const rgb = (hex: string): string => {
  const [red, green, blue] = [1, 3, 5].map((start) => Number.parseInt(hex.slice(start, start + 2), 16));
  return `\x1b[38;2;${red};${green};${blue}m`;
};

const STYLE_CODES: Record<Exclude<ColorMode, 'none'>, Record<Style, string>> = {
  basic: {
    bold: BOLD,
    dim: '\x1b[2m',
    red: '\x1b[31m',
    green: '\x1b[32m',
    yellow: '\x1b[33m',
    cyan: '\x1b[36m',
    star: '\x1b[33m',
  },
  truecolor: {
    bold: BOLD,
    dim: rgb(TRUECOLOR_PALETTE.dim),
    red: rgb(TRUECOLOR_PALETTE.red),
    green: rgb(TRUECOLOR_PALETTE.green),
    yellow: rgb(TRUECOLOR_PALETTE.yellow),
    cyan: rgb(TRUECOLOR_PALETTE.cyan),
    star: rgb(TRUECOLOR_PALETTE.star),
  },
};

const SEVERITY_COLOR: Record<Severity, Style> = {
  normal: 'green',
  warning: 'yellow',
  critical: 'red',
};

const PROVIDER_NAMES: Record<ProviderId, string> = { claude: 'Claude', chatgpt: 'ChatGPT', grok: 'Grok' };

/** Time left until the reset, e.g. "2d 3h", "3h 9m", "19m". */
export function formatCountdown(resetsAt: Date | null, now: Date): string {
  if (!resetsAt) return '';
  const remainingMs = resetsAt.getTime() - now.getTime();
  if (remainingMs <= 0) return 'now';
  // Round up, so a reset 20 s away reads "1m", not "0m".
  const totalMinutes = Math.ceil(remainingMs / 60_000);
  const days = Math.floor(totalMinutes / (DAY_MS / 60_000));
  const hours = Math.floor((totalMinutes % (DAY_MS / 60_000)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days}d ${hours}h`;
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}

export function colorMode(stream: { isTTY?: boolean }, env: NodeJS.ProcessEnv): ColorMode {
  // no-color.org: only a non-empty NO_COLOR disables colour.
  if (!stream.isTTY || env.NO_COLOR) return 'none';
  // COLORTERM is how terminals announce 24-bit colour.
  return env.COLORTERM === 'truecolor' || env.COLORTERM === '24bit' ? 'truecolor' : 'basic';
}

/** "in 3h 9m", "now" for a moment that has already passed, or "at an unknown time". */
function inTime(at: Date | null, now: Date): string {
  if (!at) return 'at an unknown time';
  return at <= now ? 'now' : `in ${formatCountdown(at, now)}`;
}

// ---------- styled text ----------

interface Segment {
  text: string;
  style?: Style;
}
type Cell = Segment[];

const segment = (text: string, style?: Style): Segment => (style ? { text, style } : { text });
const activeMark = segment('✓', 'green');
const recommendedMark = segment('★', 'star');
const cellWidth = (cell: Cell): number => cell.reduce((sum, part) => sum + part.text.length, 0);
const padCell = (cell: Cell, width: number): Cell => [...cell, segment(' '.repeat(Math.max(0, width - cellWidth(cell))))];
const joinNotes = (notes: Cell[]): Cell => notes.flatMap((note, index) => (index === 0 ? note : [segment(' · ', 'dim'), ...note]));

function paintLine(line: Cell, mode: ColorMode, highlight = false): string {
  const codes = mode === 'none' ? null : STYLE_CODES[mode];
  const reset = highlight ? '\x1b[22;39m' : RESET;
  const text = line.map((part) => (codes && part.style && part.text ? `${codes[part.style]}${part.text}${reset}` : part.text)).join('');
  if (highlight && codes) {
    const background = mode === 'truecolor' ? '\x1b[48;2;29;59;67m' : '\x1b[44m';
    return `${background}${text.trimEnd()}\x1b[K${RESET}`;
  }
  return text.trimEnd();
}

// ---------- account rows ----------

type OkUsage = Extract<AccountUsage, { status: 'ok' }>;

/** Columns every provider section shares, so they line up across providers. */
interface DataRow {
  type: 'data';
  /** Only account rows are selectable. The column header has no id. */
  id?: string;
  glyph: Cell;
  account: Cell;
  session: Cell;
  week: Cell;
  /** One cell per model column of the provider (see `extraKey`). */
  extras: Cell[];
  resetsIn: Cell;
  burn: Cell;
  note: Cell;
}

/** A row whose text runs across the limit columns: an error or an account without limits. */
interface SpanRow {
  type: 'span';
  id: string;
  glyph: Cell;
  account: Cell;
  message: Cell;
}

type Row = DataRow | SpanRow;

interface Section {
  name: string;
  header: DataRow | null;
  rows: Row[];
  /** Accounts with weekly allowance left, in burn order. */
  burnable: AccountState[];
  hasSession: boolean;
}

/** Model limits group by model ("Week (Fable)" → "Fable"); limits of unknown kind keep their label. */
const extraKey = (limit: Limit): string | null => {
  if (limit.kind === 'model') return modelName(limit.label);
  return limit.kind ? null : limit.label;
};

function pace(weekly: Limit, pausedUntil: Date | null, now: Date): number | null {
  if (weekly.percent === null || !weekly.resetsAt) return null;
  const start = pausedUntil && pausedUntil > now ? pausedUntil : now;
  const hours = Math.max((weekly.resetsAt.getTime() - start.getTime()) / HOUR_MS, 1 / 60);
  return Math.max(0, 100 - weekly.percent) / hours;
}

const paceColor = (value: number | null): Style =>
  value === null ? 'dim' : value > PACE_CRITICAL ? 'red' : value >= PACE_TIGHT ? 'yellow' : 'green';

const percentText = (percent: number): string => `${String(Math.floor(percent)).padStart(3)} %`;

function bar(percent: number, cells: number): string {
  const clamped = Math.min(100, Math.max(0, percent));
  const filled = Math.round(clamped / (100 / cells));
  return '█'.repeat(filled) + '░'.repeat(cells - filled);
}

/** A used-up limit is always red; on a row that waits for its weekly reset everything else is dimmed. */
const limitStyle = (limit: Limit, dimmed: boolean): Style =>
  isUsedUp(limit) ? 'red' : dimmed ? 'dim' : SEVERITY_COLOR[limit.severity];

function limitCell(limit: Limit | undefined, cells: number, dimmed: boolean): Cell {
  if (!limit) return [segment('—', 'dim')];
  const style = limitStyle(limit, dimmed);
  if (limit.percent === null) return [segment(limit.detail ?? 'n/a', isUsedUp(limit) ? 'red' : dimmed ? 'dim' : undefined)];
  return [segment(`${bar(limit.percent, cells)} ${percentText(limit.percent)}`, style)];
}

/**
 * A model column: its fullest limit, or "✗" when one is used up. A used-up model that comes back at
 * another time than the row's weekly reset (ChatGPT's "GPT-6 Pro 5h", "gpt-6-astra") shows when, and one
 * without a known reset says so rather than implying it comes back with the week.
 */
function extraCell(limits: Limit[], dimmed: boolean, weeklyReset: Date | null, now: Date): Cell {
  if (limits.length === 0) return [];
  const usedUp = limits.filter(isUsedUp);
  if (usedUp.length > 0) {
    const back = latestReset(usedUp);
    if (back === null) return [segment('✗ unknown', 'red')];
    const ownReset = (!weeklyReset || Math.abs(back.getTime() - weeklyReset.getTime()) > 60_000);
    return [segment(ownReset ? `✗ ${formatCountdown(back, now)}` : '✗ used', 'red')];
  }
  const known = limits.filter((limit) => limit.percent !== null);
  if (known.length === 0) return [segment(limits[0]!.detail ?? 'n/a', dimmed ? 'dim' : undefined)];
  const fullest = known.reduce((max, limit) => (limit.percent! > max.percent! ? limit : max));
  return [segment(percentText(fullest.percent!), limitStyle(fullest, dimmed))];
}

/** The weekly reset as recommend.ts orders by it: no weekly limit counts like an unknown reset, i.e. last. */
const deadline = (state: AccountState): Pick<Limit, 'resetsAt'> => ({ resetsAt: state.weekly?.resetsAt ?? null });

/** When a waiting account can be used again: the reset of its full or nearly full 5h window, or of a used-up limit of unknown kind. */
function waitsUntil(state: AccountState): Date | null {
  const { session, usage } = state;
  const sessionWaits = session !== undefined && (isUsedUp(session) || isSessionLow(session));
  return latestReset([...(sessionWaits ? [session] : []), ...unknownUsedUp(usage)]);
}

interface AccountState {
  usage: OkUsage;
  session?: Limit;
  weekly?: Limit;
  weeklyUsedUp: boolean;
  /** 5h window used up, under SESSION_ROOM % left, or a used-up limit of unknown kind. */
  paused: boolean;
  /** Reset of a used-up 5h window: until then nothing of the weekly limit can be used. */
  pausedUntil: Date | null;
}

function stateOf(usage: OkUsage): AccountState {
  const session = findKind(usage, 'session');
  const weekly = findKind(usage, 'weekly');
  const sessionUsedUp = session !== undefined && isUsedUp(session);
  return {
    usage,
    ...(session ? { session } : {}),
    ...(weekly ? { weekly } : {}),
    weeklyUsedUp: weekly !== undefined && isUsedUp(weekly),
    paused: sessionUsedUp || isSessionLow(session) || unknownUsedUp(usage).length > 0,
    pausedUntil: sessionUsedUp ? session.resetsAt : null,
  };
}

function notesFor(state: AccountState, premium: string[], now: Date): Cell {
  const { session, weekly, usage } = state;
  const notes: Cell[] = [];
  if (state.weeklyUsedUp) {
    const back = freesUpAt(usage);
    return joinNotes([[segment(back ? `week used up · back ${inTime(back, now)}` : 'week used up', 'red')]]);
  }
  if (session && isUsedUp(session)) {
    notes.push([segment(session.resetsAt ? `${session.label} back ${inTime(session.resetsAt, now)}` : `${session.label} used up`, 'yellow')]);
  } else if (session && isSessionLow(session)) {
    notes.push([segment(`${session.label} ${Math.floor(percentLeft(session) ?? 0)} % left`, 'yellow')]);
  }
  for (const limit of unknownUsedUp(usage)) {
    notes.push([segment(`${limit.label} used up`, 'yellow')]);
  }
  if (weekly && weekly.percent !== null) {
    const value = pace(weekly, state.pausedUntil, now);
    if (value !== null && value >= PACE_TIGHT) notes.push([segment(`needs ${value.toFixed(1)} %/h`, paceColor(value))]);
    if (!weekly.resetsAt) notes.push([segment('reset unknown', 'dim')]);
  }
  if (weekly?.detail) notes.push([segment(weekly.detail, 'dim')]);
  for (const model of premium) notes.push([segment(`${model} first`, 'cyan')]);
  return joinNotes(notes);
}

function stateMarker(state: AccountState, recommended: boolean): Segment {
  if (recommended) return recommendedMark;
  if (state.weeklyUsedUp) return segment('✗', 'red');
  if (state.paused) return segment('‖', 'yellow');
  return segment(' ');
}

function dataRow(state: AccountState, extras: string[], active: Cell, recommended: boolean, premium: string[], now: Date): DataRow {
  const { usage, session, weekly, weeklyUsedUp, pausedUntil } = state;
  const burn = (): Cell => {
    if (weeklyUsedUp || !weekly || weekly.percent === null) return [segment('—', 'dim')];
    return [segment(percentText(Math.max(0, 100 - weekly.percent)), paceColor(pace(weekly, pausedUntil, now)))];
  };
  const resetsIn = !weekly ? '—' : weekly.resetsAt ? formatCountdown(weekly.resetsAt, now) : 'unknown';
  return {
    type: 'data',
    id: accountId(usage.account),
    glyph: [...active, stateMarker(state, recommended)],
    account: [segment(usage.account.label, recommended ? 'bold' : weeklyUsedUp ? 'dim' : undefined)],
    session: limitCell(session, SESSION_BAR_CELLS, weeklyUsedUp),
    week: limitCell(weekly, WEEK_BAR_CELLS, weeklyUsedUp),
    extras: extras.map((key) => extraCell(usage.limits.filter((limit) => extraKey(limit) === key), weeklyUsedUp, weekly?.resetsAt ?? null, now)),
    resetsIn: [segment(resetsIn, weeklyUsedUp || !weekly ? 'dim' : undefined)],
    burn: burn(),
    note: notesFor(state, premium, now),
  };
}

/**
 * One provider's accounts in the order to burn them: accounts with weekly allowance left by weekly reset
 * (accounts waiting for their 5h window keep their place), then accounts whose weekly limit is used up,
 * by when they free up, then accounts without limits and accounts that failed.
 */
function providerSection(provider: ProviderId, usages: AccountUsage[], advice: ProviderAdvice | undefined, now: Date, activeIds?: ReadonlySet<string>): Section {
  const name = PROVIDER_NAMES[provider];
  const activeColumn = (usage: AccountUsage): Cell =>
    activeIds?.size ? [activeIds.has(accountId(usage.account)) ? activeMark : segment(' '), segment(' ')] : [];
  const ok = usages.filter((usage): usage is OkUsage => usage.status === 'ok' && usage.limits.length > 0).map(stateOf);
  const spans: SpanRow[] = usages.flatMap((usage): SpanRow[] => {
    if (usage.status === 'ok' && usage.limits.length > 0) return [];
    const id = accountId(usage.account);
    const glyph = [...activeColumn(usage), usage.status === 'error' ? segment('!', 'red') : segment(' ')];
    const account = [segment(usage.account.label, 'dim')];
    if (usage.status === 'error') {
      const hint = usage.hint ? [segment(` — run: ${usage.hint}`, 'dim')] : [];
      return [{ type: 'span', id, glyph, account, message: [segment(usage.message, 'red'), ...hint] }];
    }
    return [{ type: 'span', id, glyph, account, message: [segment('no limits reported', 'dim')] }];
  });
  const freeAt = (state: AccountState): Pick<Limit, 'resetsAt'> => ({ resetsAt: freesUpAt(state.usage) });
  const burnable = ok.filter((state) => !state.weeklyUsedUp).sort((first, second) => byDeadline(deadline(first), deadline(second)));
  const usedUp = ok.filter((state) => state.weeklyUsedUp).sort((first, second) => byDeadline(freeAt(first), freeAt(second)));

  const extras = [...new Set(ok.flatMap((state) => state.usage.limits.map(extraKey).filter((key) => key !== null)))];
  // Each model with room is suggested once: on the first account in burn order that still has it.
  const premiumFor = new Map<AccountState, string[]>();
  for (const model of extras.filter((key) => ok.some((state) => state.usage.limits.some((limit) => limit.kind === 'model' && modelName(limit.label) === key)))) {
    const first = burnable.find((state) => {
      const limits = state.usage.limits.filter((limit) => limit.kind === 'model' && modelName(limit.label) === model);
      return limits.length > 0 && !limits.some(isUsedUp);
    });
    if (first) premiumFor.set(first, [...(premiumFor.get(first) ?? []), model]);
  }

  const recommendedId = advice?.accountId ?? null;
  const rows: Row[] = [...burnable, ...usedUp].map((state) => {
    const recommended = accountId(state.usage.account) === recommendedId;
    return dataRow(state, extras, activeColumn(state.usage), recommended, premiumFor.get(state) ?? [], now);
  });
  const sessionLabel = ok.find((state) => state.session)?.session?.label ?? '5h';
  const bold = (text: string) => [segment(text, 'bold')];
  const header: DataRow | null =
    ok.length === 0
      ? null
      : {
          type: 'data',
          glyph: [],
          account: bold(name),
          session: bold(sessionLabel),
          week: bold('Week'),
          extras: extras.map(bold),
          resetsIn: bold('Resets in'),
          burn: bold('Burn'),
          note: [],
        };
  return { name, header, rows: [...rows, ...spans], burnable, hasSession: ok.some((state) => state.session) };
}

/** All sections share one set of column widths, so 5h, Week, Resets in and Burn line up across providers. */
function sectionLines(sections: Section[]): OverviewLine[][] {
  const dataRows = sections.flatMap((section) => [...(section.header ? [section.header] : []), ...section.rows.filter((row): row is DataRow => row.type === 'data')]);
  const allRows = sections.flatMap((section) => section.rows);
  const hasSession = sections.some((section) => section.hasSession);
  const extraSlots = Math.max(0, ...dataRows.map((row) => row.extras.length));
  const widthOf = (pick: (row: DataRow) => Cell) => Math.max(0, ...dataRows.map((row) => cellWidth(pick(row))));
  const widths = {
    glyph: Math.max(1, ...allRows.map((row) => cellWidth(row.glyph))),
    account: Math.max(widthOf((row) => row.account), ...allRows.map((row) => cellWidth(row.account)), ...sections.map((section) => section.name.length)),
    session: widthOf((row) => row.session),
    week: widthOf((row) => row.week),
    extras: Array.from({ length: extraSlots }, (_, index) => widthOf((row) => row.extras[index] ?? [])),
    resetsIn: widthOf((row) => row.resetsIn),
    burn: widthOf((row) => row.burn),
  };
  const lead = (row: Row): Cell => [...padCell(row.glyph, widths.glyph), segment(' '), ...padCell(row.account, widths.account), segment('  ')];
  const line = (row: Row): Cell => {
    if (row.type === 'span') return [...lead(row), ...row.message];
    const columns: Cell[] = [
      ...(hasSession ? [padCell(row.session, widths.session)] : []),
      padCell(row.week, widths.week),
      ...widths.extras.map((width, index) => padCell(row.extras[index] ?? [], width)),
      padCell(row.resetsIn, widths.resetsIn),
      padCell(row.burn, widths.burn),
      row.note,
    ];
    return [...lead(row), ...columns.flatMap((cell, index) => (index === 0 ? cell : [segment('  '), ...cell]))];
  };
  return sections.map((section) => [
    { cells: section.header ? line(section.header) : [segment(' '.repeat(widths.glyph + 1)), segment(section.name, 'bold')] },
    ...section.rows.map((row) => ({ cells: line(row), id: row.id })),
  ]);
}

// ---------- "Use now" ----------

function useNowLine(name: string, advice: ProviderAdvice | undefined, usages: AccountUsage[], burnable: AccountState[], now: Date): Cell {
  const labelOf = (id: string | undefined) => usages.find((usage) => accountId(usage.account) === id)?.account.label ?? id ?? '';
  const lead = (glyph: Segment) => [glyph, segment(' '), segment(name, 'bold')];
  if (!advice) return [...lead(segment('✗', 'red')), segment('  '), segment('no data: every account failed', 'red')];
  if (advice.noData) return [...lead(segment('✗', 'red')), segment('  '), segment('no 5h or weekly limit data to recommend from', 'dim')];
  if (advice.accountId === null) {
    const where = advice.availableAccountId ? [segment(' on '), segment(labelOf(advice.availableAccountId), 'bold')] : [];
    return [...lead(segment('✗', 'red')), segment('  '), segment('nothing usable', 'red'), segment(` — back ${inTime(advice.availableAt ?? null, now)}`), ...where];
  }
  const recommended = burnable.find((state) => accountId(state.usage.account) === advice.accountId);
  const parts: Cell = [...lead(recommendedMark), segment('  use '), segment(labelOf(advice.accountId), 'bold')];
  const details: Cell[] = [];
  if (advice.weeklyLeft !== undefined) {
    const left = Math.floor(advice.weeklyLeft);
    const weekly = recommended?.weekly;
    const style = weekly ? paceColor(pace(weekly, null, now)) : undefined;
    details.push([segment(advice.weeklyResetsAt ? `${left} % lapses ${inTime(advice.weeklyResetsAt, now)}` : `${left} % left, reset unknown`, style)]);
  }
  if (advice.sessionLeft !== undefined) details.push([segment(`${advice.sessionLabel ?? '5h'} ${Math.floor(advice.sessionLeft)} % free`)]);
  // An account due earlier that waits for its 5h window: say when to switch back to it.
  const recommendedIndex = recommended ? burnable.indexOf(recommended) : -1;
  const waiting = burnable.slice(0, Math.max(0, recommendedIndex)).find((state) => state.paused && byDeadline(deadline(state), deadline(recommended!)) < 0);
  if (waiting) {
    const until = waitsUntil(waiting);
    const when = until ? inTime(until, now) : 'when it frees up';
    details.push([segment(`back to ${waiting.usage.account.label} ${when}`, 'yellow')]);
  }
  return details.length === 0 ? parts : [...parts, segment(' — '), ...details.flatMap((detail, index) => (index === 0 ? detail : [segment(' · '), ...detail]))];
}

// ---------- tools ----------

const TOOL_NAME_GAP = 3;
const TOOL_VERSION_GAP = 2;
const heading = (title: string, subtitle: Cell): Cell => [segment(title, 'bold'), segment('  '), ...subtitle];

function toolLines(tools: ToolStatus[]): Cell[] {
  if (tools.length === 0) return [];
  const nameWidth = Math.max(...tools.map((tool) => tool.id.length)) + TOOL_NAME_GAP;
  const versionWidth = Math.max(...tools.map((tool) => tool.installed.length)) + TOOL_VERSION_GAP;
  const outdated = tools.some((tool) => tool.updateAvailable);
  const state = (tool: ToolStatus): Cell => {
    if (tool.updateAvailable) return [segment(`→ ${tool.latest}`, 'yellow')];
    return tool.latest === null ? [] : [segment('✓ latest', 'green')];
  };
  return [
    heading('Tools', [
      segment(outdated ? 'installed CLI versions · update with: ' : 'installed CLI versions', 'dim'),
      ...(outdated ? [segment('aiu update', 'cyan')] : []),
    ]),
    ...tools.map((tool) => [segment(`    ${tool.id.padEnd(nameWidth)}${tool.installed.padEnd(versionWidth)}`), ...state(tool)]),
  ];
}

/**
 * The `Tools` section: the installed version of each CLI tool and, when there is a newer one, that version.
 * Empty when no tool is installed.
 */
export function renderTools(tools: ToolStatus[], options: { color: ColorMode }): string {
  return toolLines(tools)
    .map((line) => paintLine(line, options.color))
    .join('\n');
}

const UPDATE_NAME_WIDTH = 9;
const UPDATE_VERSION_WIDTH = 20;

/** One line of `aiu update`: the tool, its version (or the change) and what happened. */
export function renderUpdateOutcome(outcome: UpdateOutcome, options: { color: ColorMode }): string {
  const versions = outcome.status === 'updated' ? `${outcome.from} → ${outcome.to}` : outcome.status === 'missing' ? '' : outcome.version;
  const result: Record<UpdateOutcome['status'], Segment> = {
    updated: segment('✓ updated', 'green'),
    current: segment('✓ already latest', 'green'),
    failed: segment(`! failed: ${outcome.status === 'failed' ? outcome.reason : ''}`, 'red'),
    missing: segment('! not installed', 'red'),
  };
  return paintLine([segment(`  ${outcome.id.padEnd(UPDATE_NAME_WIDTH)}${versions.padEnd(UPDATE_VERSION_WIDTH)}`), result[outcome.status]], options.color);
}

interface OverviewOptions {
  tools?: ToolStatus[];
  activeIds?: ReadonlySet<string>;
}

interface OverviewLine {
  cells: Cell;
  id?: string;
}

/** Keep account ids attached to the sorted rows so the picker follows the exact printed order. */
export function layoutOverview(usages: AccountUsage[], now: Date, options: OverviewOptions) {
  const advice = recommend(usages, now);
  const providers = [...new Set(usages.map((usage) => usage.account.provider))];
  const byProvider = (provider: ProviderId) => usages.filter((usage) => usage.account.provider === provider);
  const adviceFor = (provider: ProviderId) => advice.providers.find((entry) => entry.provider === provider);
  const sections = providers.map((provider) => providerSection(provider, byProvider(provider), adviceFor(provider), now, options.activeIds));
  const nameWidth = Math.max(...sections.map((section) => section.name.length));
  const indent = (line: Cell): Cell => (line.length === 0 ? line : [segment('  '), ...line]);
  const intro: Cell[] = [
    heading('Use now', [segment('which account to work on right now', 'dim')]),
    ...providers.map((provider, index) =>
      indent(useNowLine(sections[index]!.name.padEnd(nameWidth), adviceFor(provider), byProvider(provider), sections[index]!.burnable, now)),
    ),
    [],
    heading('Accounts', [activeMark, segment(' active  ', 'dim'), recommendedMark, segment(' recommended  ·  earliest weekly reset first', 'dim')]),
  ];
  const lines: OverviewLine[] = intro.map((cells) => ({ cells }));
  sectionLines(sections).forEach((section, index) => {
    if (index > 0) lines.push({ cells: [] });
    for (const { cells, id } of section) lines.push({ cells: indent(cells), id });
  });
  const tools = toolLines(options.tools ?? []);
  if (tools.length) lines.push({ cells: [] }, ...tools.map((cells) => ({ cells })));
  const recommended = new Set(advice.providers.map((entry) => entry.accountId));
  return { lines, recommended };
}

export function renderOverview(usages: AccountUsage[], now: Date, options: OverviewOptions & { color: ColorMode }): string {
  return layoutOverview(usages, now, options).lines.map(({ cells }) => paintLine(cells, options.color)).join('\n');
}

/** Wrap before adding ANSI styles so the picker can scroll by terminal rows without splitting escape codes. */
export function renderPickerLine(line: OverviewLine, color: ColorMode, width: number, focused: boolean): string[] {
  // The cursor occupies the overview's existing two-space indent.
  const cells = focused ? [segment('❯ ', 'cyan'), ...line.cells.slice(1)] : line.cells;
  const rows: Cell[] = [[]];
  let room = width;
  for (const part of cells) {
    let text = part.text.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
    while (text.length) {
      if (!room) {
        rows.push([]);
        room = width;
      }
      const chunk = text.slice(0, room);
      rows.at(-1)!.push(segment(chunk, part.style));
      room -= chunk.length;
      text = text.slice(chunk.length);
    }
  }
  while (rows.length > 1 && rows.at(-1)!.every((part) => !part.text.trim())) rows.pop();
  return rows.map((row) => paintLine(row, color, focused));
}

export function renderJson(usages: AccountUsage[], now: Date, tools: ToolStatus[] = [], activeIds?: ReadonlySet<string>): string {
  const accounts = usages.map((usage) => {
    const id = accountId(usage.account);
    const base = {
      id,
      provider: usage.account.provider,
      label: usage.account.label,
      status: usage.status,
      ...(activeIds ? { active: activeIds.has(id) } : {}),
    };
    if (usage.status === 'error') {
      return { ...base, message: usage.message, ...(usage.hint ? { hint: usage.hint } : {}) };
    }
    return {
      ...base,
      ...(usage.plan ? { plan: usage.plan } : {}),
      limits: usage.limits.map((limit) => ({
        label: limit.label,
        ...(limit.kind ? { kind: limit.kind } : {}),
        percent: limit.percent,
        resetsAt: limit.resetsAt ? limit.resetsAt.toISOString() : null,
        severity: limit.severity,
        ...(limit.detail ? { detail: limit.detail } : {}),
      })),
    };
  });
  // JSON.stringify turns the Dates in the advice into ISO strings.
  return JSON.stringify({ generatedAt: now.toISOString(), accounts, recommendation: recommend(usages, now), tools }, null, 2);
}
