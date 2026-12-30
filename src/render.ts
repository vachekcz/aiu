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
const MINUTE_MS = 60_000;
const SESSION_BAR_CELLS = 5;
const WEEK_BAR_CELLS = 10;
const COMPACT_WEEK_BAR_CELLS = 5;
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

export const PROVIDER_NAMES: Record<ProviderId, string> = { claude: 'Claude', chatgpt: 'ChatGPT', grok: 'Grok' };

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
    return `${background}${text}${RESET}`;
  }
  return text;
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
  session: (barCells: number) => Cell;
  sessionReset: Cell;
  /** The row's own period when the provider mixes weekly and monthly allowances. */
  period?: Cell;
  week: (barCells: number) => Cell;
  weekReset: Cell;
  /** One cell per model column of the provider (see `extraKey`). */
  extras: Cell[];
  burn: Cell;
  notes: Cell[];
}

/** A row whose text runs across the limit columns: an error or an account without limits. */
interface SpanRow {
  type: 'span';
  id: string;
  glyph: Cell;
  account: Cell;
  message: Cell;
  hint?: string;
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

type Pace = number | 'unused' | 'brief' | null;

/** Only time after an exhausted session reopens counts towards spending the current allowance. */
function pace(weekly: Limit | undefined, start: Date | null, now: Date): Pace {
  if (!weekly?.resetsAt || weekly.resetsAt <= now || !start) return null;
  const usableMs = weekly.resetsAt.getTime() - Math.max(start.getTime(), now.getTime());
  if (usableMs <= 0) return 'unused';
  if (usableMs < MINUTE_MS) return 'brief';
  const left = percentLeft(weekly);
  return left === undefined ? null : left / (usableMs / HOUR_MS);
}

function paceColor(value: Pace): Style {
  if (value === null) return 'dim';
  if (typeof value !== 'number' || value > PACE_CRITICAL) return 'red';
  return value >= PACE_TIGHT ? 'yellow' : 'green';
}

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
  const meter = cells ? bar(limit.percent, cells) + ' ' : '';
  return [segment(meter + percentText(limit.percent), style)];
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

interface AccountState {
  usage: OkUsage;
  session?: Limit;
  weekly?: Limit;
  weeklyUsedUp: boolean;
  /** Full or nearly full session and used-up limits of unknown kind that delay switching back. */
  waitingFor: Limit[];
  pace: Pace;
}

function stateOf(usage: OkUsage, now: Date): AccountState {
  const session = findKind(usage, 'session');
  const weekly = findKind(usage, 'weekly');
  const sessionUsedUp = session !== undefined && isUsedUp(session);
  const waitingFor = unknownUsedUp(usage);
  if (session && (sessionUsedUp || isSessionLow(session))) waitingFor.push(session);
  return {
    usage,
    ...(session ? { session } : {}),
    ...(weekly ? { weekly } : {}),
    weeklyUsedUp: weekly !== undefined && isUsedUp(weekly),
    waitingFor,
    pace: pace(weekly, sessionUsedUp ? session.resetsAt : now, now),
  };
}

/** A known deadline can rule out a switch even when another waiting limit has no reset time. */
function waitLeavesTooLittleTime({ weekly, waitingFor }: AccountState, now: Date): boolean {
  if (!weekly?.resetsAt) return false;
  const lastStart = weekly.resetsAt.getTime() - MINUTE_MS;
  return now.getTime() > lastStart || waitingFor.some((limit) => limit.resetsAt && limit.resetsAt.getTime() > lastStart);
}

// The long allowance can also be a monthly pool or a provider-specific rolling window.
const periodLabel = (limit: Limit) => limit.label.replace(/ \(all\)$/, '') || 'Week';

function notesFor(state: AccountState, premium: string[], now: Date): Cell[] {
  const { session, weekly, usage, pace } = state;
  const notes: Cell[] = [];
  if (weekly && state.weeklyUsedUp) {
    const back = freesUpAt(usage);
    const used = `${periodLabel(weekly).toLowerCase()} used up`;
    return [[segment(back ? `${used} · back ${inTime(back, now)}` : used, 'red')]];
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
    if (pace === 'unused') notes.unshift([segment('will lapse unused', 'red')]);
    if (pace === 'brief') notes.unshift([segment('<1m to use it', 'red')]);
    if (typeof pace === 'number' && pace >= PACE_TIGHT) notes.push([segment(`needs ${pace.toFixed(1)} %/h`, paceColor(pace))]);
    if (!weekly.resetsAt) notes.push([segment('reset unknown', 'dim')]);
  }
  if (weekly?.detail) notes.push([segment(weekly.detail, 'dim')]);
  for (const model of premium) notes.push([segment(`${model} first`, 'cyan')]);
  return notes;
}

/** Signing in again takes a browser, so say it a week ahead. Any earlier it would only take up room. */
const LOGIN_NOTICE_MS = 7 * DAY_MS;

function loginNotes(usage: AccountUsage, cliLoginEndsAt: Date | undefined, now: Date): Cell[] {
  const note = (name: string, endsAt: Date | undefined): Cell[] => {
    if (!endsAt || endsAt.getTime() - now.getTime() > LOGIN_NOTICE_MS) return [];
    return [[segment(endsAt <= now ? `${name} may have ended` : `${name} ends within ${formatCountdown(endsAt, now)}`, 'yellow')]];
  };
  return [...note('usage login', usage.status === 'ok' ? usage.loginEndsAt : undefined), ...note('CLI login', cliLoginEndsAt)];
}

function stateMarker(state: AccountState, recommended: boolean): Segment {
  if (recommended) return recommendedMark;
  if (state.weeklyUsedUp) return segment('✗', 'red');
  if (state.waitingFor.length) return segment('‖', 'yellow');
  return segment(' ');
}

function dataRow(state: AccountState, extras: string[], active: Cell, recommended: boolean, premium: string[], now: Date, mixedPeriods: boolean, cliLoginEndsAt?: Date): DataRow {
  const { usage, session, weekly, weeklyUsedUp, pace } = state;
  const burn = (): Cell => {
    const left = percentLeft(weekly);
    if (weeklyUsedUp || left === undefined) return [segment('—', 'dim')];
    return [segment(percentText(left), paceColor(pace))];
  };
  const sessionReset = session?.resetsAt ? formatCountdown(session.resetsAt, now) : '—';
  const weekReset = !weekly ? '—' : formatCountdown(weekly.resetsAt, now) || 'unknown';
  return {
    type: 'data',
    id: accountId(usage.account),
    glyph: [...active, stateMarker(state, recommended)],
    account: [segment(usage.account.label, recommended ? 'bold' : weeklyUsedUp ? 'dim' : undefined)],
    session: (cells) => limitCell(session, cells, weeklyUsedUp),
    sessionReset: [segment(sessionReset, weeklyUsedUp || !session?.resetsAt ? 'dim' : undefined)],
    period: mixedPeriods && weekly ? [segment(periodLabel(weekly))] : undefined,
    week: (cells) => limitCell(weekly, cells, weeklyUsedUp),
    weekReset: [segment(weekReset, weeklyUsedUp || !weekly ? 'dim' : undefined)],
    extras: extras.map((key) => extraCell(usage.limits.filter((limit) => extraKey(limit) === key), weeklyUsedUp, weekly?.resetsAt ?? null, now)),
    burn: burn(),
    notes: [...notesFor(state, premium, now), ...loginNotes(usage, cliLoginEndsAt, now)],
  };
}

/**
 * One provider's accounts in the order to burn them: accounts with weekly allowance left by weekly reset
 * (accounts waiting for their 5h window keep their place), then accounts whose weekly limit is used up,
 * by when they free up, then accounts without limits and accounts that failed.
 */
function providerSection(provider: ProviderId, usages: AccountUsage[], advice: ProviderAdvice | undefined, now: Date, { activeIds, cliLoginEnds }: OverviewOptions): Section {
  const name = PROVIDER_NAMES[provider];
  const activeColumn = (usage: AccountUsage): Cell =>
    activeIds?.size ? [activeIds.has(accountId(usage.account)) ? activeMark : segment(' '), segment(' ')] : [];
  const ok = usages.filter((usage): usage is OkUsage => usage.status === 'ok' && usage.limits.length > 0).map((usage) => stateOf(usage, now));
  const spans: SpanRow[] = usages.flatMap((usage): SpanRow[] => {
    if (usage.status === 'ok' && usage.limits.length > 0) return [];
    const id = accountId(usage.account);
    const glyph = [...activeColumn(usage), usage.status === 'error' ? segment('!', 'red') : segment(' ')];
    const account = [segment(usage.account.label, 'dim')];
    // The notes go first, so that the command in the hint stays next to the message it belongs to.
    const message = (text: Segment) => joinNotes([...loginNotes(usage, cliLoginEnds?.get(id), now), [text]]);
    if (usage.status === 'error') {
      return [{ type: 'span', id, glyph, account, message: message(segment(usage.message, 'red')), hint: usage.hint }];
    }
    return [{ type: 'span', id, glyph, account, message: message(segment('no limits reported', 'dim')) }];
  });
  const freeAt = (state: AccountState): Pick<Limit, 'resetsAt'> => ({ resetsAt: freesUpAt(state.usage) });
  const burnable = ok.filter((state) => !state.weeklyUsedUp).sort((first, second) => byDeadline(deadline(first), deadline(second)));
  const usedUp = ok.filter((state) => state.weeklyUsedUp).sort((first, second) => byDeadline(freeAt(first), freeAt(second)));

  const extras = [...new Set(ok.flatMap((state) => state.usage.limits.map(extraKey).filter((key) => key !== null)))];
  // Each model with room is suggested once: on the first account in burn order that still has it.
  const premiumFor = new Map<AccountState, string[]>();
  for (const model of extras.filter((key) => ok.some((state) => state.usage.limits.some((limit) => limit.kind === 'model' && modelName(limit.label) === key)))) {
    const first = burnable.find((state) => {
      if (state.session && isUsedUp(state.session) && waitLeavesTooLittleTime(state, now)) return false;
      const limits = state.usage.limits.filter((limit) => limit.kind === 'model' && modelName(limit.label) === model);
      return limits.length > 0 && !limits.some(isUsedUp);
    });
    if (first) premiumFor.set(first, [...(premiumFor.get(first) ?? []), model]);
  }

  const recommendedId = advice?.accountId ?? null;
  const periods = [...new Set(ok.flatMap(({ weekly }) => weekly ? [periodLabel(weekly)] : []))];
  const rows: Row[] = [...burnable, ...usedUp].map((state) => {
    const id = accountId(state.usage.account);
    const premium = premiumFor.get(state) ?? [];
    return dataRow(state, extras, activeColumn(state.usage), id === recommendedId, premium, now, periods.length > 1, cliLoginEnds?.get(id));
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
          session: () => bold(sessionLabel),
          sessionReset: bold('Resets in'),
          week: () => bold(periods.length > 1 ? 'Limit' : periods[0] ?? 'Week'),
          weekReset: bold('Resets in'),
          extras: extras.map(bold),
          burn: bold('Burn'),
          notes: [],
        };
  return { name, header, rows: [...rows, ...spans], burnable, hasSession: ok.some((state) => state.session) };
}

/** When the header would wrap, keep each countdown in the same field as its limit. */
function wrappedFields(row: DataRow, header: DataRow, hasSession: boolean, width: number): Cell[] {
  const field = (label: Cell, value: Cell): Cell => [...label, segment(' '), ...value];
  const week = (cells: number): Cell => [
    ...field(row.period ?? header.week(0), row.week(cells)), segment(' '), ...field(header.weekReset, row.weekReset),
  ];
  const withBar = week(COMPACT_WEEK_BAR_CELLS);
  return [
    ...(hasSession ? [[...field(header.session(0), row.session(0)), segment(' '), ...field(header.sessionReset, row.sessionReset)]] : []),
    cellWidth(withBar) <= width ? withBar : week(0),
    ...row.extras.flatMap((cell, i) => cell.length ? [field(header.extras[i]!, cell)] : []),
    field(header.burn, row.burn),
    ...row.notes,
  ];
}

/** All sections share one set of column widths, so limits and their resets line up across providers. */
function sectionLines(sections: Section[], width: number, compact = false): OverviewLine[] {
  const dataRows = sections.flatMap((section) => [...(section.header ? [section.header] : []), ...section.rows.filter((row): row is DataRow => row.type === 'data')]);
  const allRows = sections.flatMap((section) => section.rows);
  const hasSession = sections.some((section) => section.hasSession);
  const extraSlots = Math.max(0, ...dataRows.map((row) => row.extras.length));
  const widths = {
    glyph: Math.max(1, ...allRows.map((row) => cellWidth(row.glyph))),
    account: Math.max(0, ...allRows.map((row) => cellWidth(row.account)), ...sections.map((section) => section.name.length)),
  };
  // In a compact table, make room for both countdowns before spending columns on bars.
  const weekCells = compact ? (hasSession ? 0 : COMPACT_WEEK_BAR_CELLS) : WEEK_BAR_CELLS;
  const columns = (row: DataRow): Cell[] => [
    ...(hasSession ? [row.session(compact ? 0 : SESSION_BAR_CELLS), row.sessionReset, [segment('│', 'dim')]] : []),
    row.period ? [...row.period, segment(' '), ...row.week(weekCells)] : row.week(weekCells), row.weekReset,
    ...Array.from({ length: extraSlots }, (_, i) => row.extras[i] ?? []), row.burn,
  ];
  const sizes: number[] = [];
  for (const row of dataRows) {
    for (const [i, cell] of columns(row).entries()) sizes[i] = Math.max(sizes[i] ?? 0, cellWidth(cell));
  }
  const tableWidth = (spacing: number) => 3 + widths.glyph + widths.account + sizes.reduce((n, size) => n + size + spacing, 0);
  // Try narrower gaps before wrapping notes or dropping either bar for the extra countdown.
  const notesWidth = Math.max(0, ...dataRows.map((row) => cellWidth(joinNotes(row.notes))));
  const tight = hasSession && tableWidth(2) + (notesWidth ? 2 + notesWidth : 0) > width;
  const gap = segment(compact || tight ? ' ' : '  ');
  const aligned = tableWidth(gap.text.length) <= width;
  if (!aligned && !compact) return sectionLines(sections, width, true);
  const lead = (row: Row, aligned: boolean) => [
    segment('  '), ...padCell(row.glyph, widths.glyph), segment(' '),
    ...padCell(row.account, aligned ? widths.account : 0), gap,
  ];
  const tableRow = (row: DataRow): Cell => {
    const cells = columns(row);
    return [...lead(row, true), ...sizes.flatMap((size, i) => [...padCell(cells[i]!, size), gap]), ...joinNotes(row.notes)];
  };

  return sections.flatMap(({ name, rows, header }, index): OverviewLine[] => [
    ...(index ? [{ cells: [] }] : []),
    { cells: aligned && header ? tableRow(header) : [segment(' '.repeat(widths.glyph + 3)), segment(name, 'bold')] },
    ...rows.map((row): OverviewLine => {
      if (row.type === 'span') return { id: row.id, cells: [...lead(row, aligned), ...row.message], hint: row.hint };
      if (aligned) return { id: row.id, cells: tableRow(row) };
      return { id: row.id, cells: lead(row, false), fields: wrappedFields(row, header!, hasSession, width) };
    }),
  ]);
}

// ---------- "Use now" ----------

function useNowLine(
  name: string, advice: ProviderAdvice | undefined, usages: AccountUsage[], burnable: AccountState[], now: Date, activeIds?: ReadonlySet<string>,
): Cell {
  const labelOf = (id: string | undefined) => usages.find((usage) => accountId(usage.account) === id)?.account.label ?? id ?? '';
  const lead = (glyph: Segment) => [glyph, segment(' '), segment(name, 'bold')];
  if (!advice) return [...lead(segment('✗', 'red')), segment('  '), segment('no data: every account failed', 'red')];
  if (advice.noData) return [...lead(segment('✗', 'red')), segment('  '), segment('no 5h or weekly limit data to recommend from', 'dim')];
  if (advice.accountId === null) {
    const next = usages.find((usage) => accountId(usage.account) === advice.availableAccountId);
    const week = next?.status === 'ok' && findKind(next, 'weekly');
    const status = week && isUsedUp(week) ? `${periodLabel(week)} full` : 'Unavailable';
    const where = next ? [segment(' '), segment(next.account.label, 'dim')] : [];
    return [...lead(segment('✗', 'red')), segment('  '), segment(status.padEnd(10), 'red'), ...where,
      segment(` — back ${inTime(advice.availableAt ?? null, now)}`)];
  }
  const recommended = burnable.find((state) => accountId(state.usage.account) === advice.accountId);
  const action = activeIds?.has(advice.accountId) ? 'Keep using' : 'Switch to';
  const parts: Cell = [...lead(recommendedMark), segment(`  ${action.padEnd(10)} `), segment(labelOf(advice.accountId), 'bold')];
  const details: Cell[] = [];
  if (advice.weeklyLeft !== undefined) {
    const left = Math.floor(advice.weeklyLeft);
    const style = recommended ? paceColor(recommended.pace) : undefined;
    details.push([segment(advice.weeklyResetsAt ? `${left} % lapses ${inTime(advice.weeklyResetsAt, now)}` : `${left} % left, reset unknown`, style)]);
  }
  if (advice.sessionLeft !== undefined) details.push([segment(`${advice.sessionLabel ?? '5h'} ${Math.floor(advice.sessionLeft)} % free`)]);
  // Only suggest switching back when the earlier allowance has at least a minute left after the wait.
  const waiting = recommended && burnable.find((state) =>
    state.waitingFor.length && byDeadline(deadline(state), deadline(recommended)) < 0 && !waitLeavesTooLittleTime(state, now),
  );
  if (waiting) {
    const until = latestReset(waiting.waitingFor);
    const when = until ? inTime(until, now) : 'when it frees up';
    details.push([segment(`back to ${waiting.usage.account.label} ${when}`, 'yellow')]);
  }
  return details.length === 0 ? parts : [...parts, segment('  '), ...joinNotes(details)];
}

// ---------- tools ----------

const TOOL_NAME_GAP = 3;
const TOOL_VERSION_GAP = 2;

function toolPanel(tools: ToolStatus[]): Panel {
  const nameWidth = Math.max(...tools.map((tool) => tool.id.length)) + TOOL_NAME_GAP;
  const versionWidth = Math.max(...tools.map((tool) => tool.installed.length)) + TOOL_VERSION_GAP;
  const updates = tools.filter((tool) => tool.updateAvailable).length;
  const state = (tool: ToolStatus): Cell => {
    if (tool.updateAvailable) return [segment(`→ ${tool.latest}`, 'yellow')];
    return tool.latest === null ? [] : [segment('✓ latest', 'green')];
  };
  return {
    title: 'Tools',
    hint: updates ? [segment(`${updates} update${updates === 1 ? '' : 's'} · `, 'dim'), segment('aiu update', 'cyan')] : [],
    rows: tools.map((tool) => ({
      cells: [segment(tool.id.padEnd(nameWidth)), segment(tool.installed.padEnd(versionWidth)), ...state(tool)],
    })),
  };
}

export function renderTools(tools: ToolStatus[], options: PrintOptions): string {
  return tools.length ? printPanels([toolPanel(tools)], options) : '';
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

interface PrintOptions {
  color: ColorMode;
  width?: number;
}

interface OverviewOptions {
  tools?: ToolStatus[];
  activeIds?: ReadonlySet<string>;
  cliLoginEnds?: ReadonlyMap<string, Date>;
  width?: number;
}

interface OverviewLine {
  cells: Cell;
  fields?: Cell[];
  id?: string;
  hint?: string;
}

interface Panel {
  title: string;
  hint: Cell;
  rows: OverviewLine[];
}

interface ScreenLine {
  text: string;
  id?: string;
  gap?: boolean;
}

/** Freshness of the picker's data. `nextMs` is null while a load is running. */
export interface RefreshStatus {
  /** Age of the oldest row on screen. */
  ageMs: number;
  nextMs: number | null;
  /** The last load left some rows alone. */
  failed: boolean;
}

/** Time that has passed or is left, to the second: "24s", "3m 12s", "1h 5m". */
export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m ${seconds % 60}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** The status in its long and its short form; the top border takes the first that fits. */
function statusHints({ ageMs, nextMs, failed }: RefreshStatus): Cell[] {
  if (nextMs === null) return [[segment('Refreshing…', 'cyan')]];
  const age = formatElapsed(ageMs);
  // Round up, so the countdown reads 0s only once the load is due.
  const next = formatElapsed(Math.ceil(nextMs / 1000) * 1000);
  if (failed) {
    return [
      [segment('Refresh failed', 'yellow'), segment(` · data ${age} old · retry in ${next}`, 'dim')],
      [segment('failed', 'yellow'), segment(` · ${age} old`, 'dim')],
    ];
  }
  return [[segment(`Updated ${age} ago · refresh in ${next}`, 'dim')], [segment(`${age} old · next ${next}`, 'dim')]];
}

/** Wrap styled content before painting so every continuation stays inside the same frame. */
function wrap(cells: Cell, width: number, fields?: Cell[]): Cell[] {
  const rows: Cell[] = [[]];
  let room = width;
  const nextLine = (length: number) => {
    const indent = Math.min(4, Math.max(0, width - length));
    rows.push([segment(' '.repeat(indent))]);
    room = width - indent;
  };
  const append = (part: Segment) => {
    let text = part.text.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
    const length = text.trimEnd().length;
    if (length > room && length <= width) {
      nextLine(length);
      text = text.trimStart();
    }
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
  };
  cells.forEach(append);
  fields?.forEach((field, index) => {
    // Keep a label with its value, and only separate fields on the same line.
    const length = cellWidth(field);
    if (length + (index ? 3 : 0) > room) nextLine(length);
    else if (index) append(segment(' · ', 'dim'));
    field.forEach(append);
  });
  while (rows.length > 1 && rows.at(-1)!.every((part) => !part.text.trim())) rows.pop();
  return rows;
}

function renderPanels(
  panels: Panel[],
  { color, width, height, selectedId, status }: PrintOptions & { height?: number; selectedId?: string; status?: RefreshStatus },
): ScreenLine[] {
  const natural = Math.max(...panels.flatMap(({ title, rows, hint }) => [
    title.length + cellWidth(hint) + 10,
    ...rows.map((line) => cellWidth(line.cells) + (line.fields ? cellWidth(joinNotes(line.fields)) : 0)
      + (line.hint ? line.hint.length + 8 : 0) + 4),
  ]));
  const size = Math.min(width || natural, natural);
  const framed = size >= 16;
  const inside = framed ? size - 4 : Math.max(1, size);
  const edge = (text: string) => segment(text, 'dim');
  const side = framed ? paintLine([edge('│')], color) : '';
  const result: ScreenLine[] = [];
  const commands: string[] = [];
  for (const [index, { title, rows, hint }] of panels.entries()) {
    if (result.length) result.push({ text: '', gap: true });
    if (framed) {
      const room = size - title.length - 5;
      // The status is not part of `natural`: it takes what room the frame has and never widens it.
      const hints = index === 0 && status ? [...statusHints(status), hint] : [hint];
      const fitting = hints.find((candidate) => candidate.length && cellWidth(candidate) + 3 <= room);
      const right = fitting ? [segment(' '), ...fitting, edge(' ─')] : [];
      result.push({ text: paintLine([
        edge('╭─ '), segment(title, 'bold'), edge(' ' + '─'.repeat(room - cellWidth(right))), ...right, edge('╮'),
      ], color) });
    } else {
      result.push({ text: paintLine([segment(title.slice(0, inside), 'bold')], color) });
    }

    for (const line of rows) {
      if (!line.cells.length) {
        result.push({ text: framed ? side + ' '.repeat(inside + 2) + side : '', gap: true });
        continue;
      }
      const focused = !!line.id && selectedId === line.id;
      const cells = focused ? [segment('❯ ', 'cyan'), ...line.cells.slice(1)] : [...line.cells];
      if (line.hint) {
        // Never insert a frame edge into a command, in particular a quoted GROK_HOME.
        if (line.hint.length <= inside) {
          cells.push(segment(' — run: ', 'dim'), segment(line.hint, 'dim'));
        } else if (height === undefined) {
          commands.push(line.hint.replace(/[\x00-\x1f\x7f-\x9f]/g, ' '));
          cells.push(segment(` — see command ${commands.length} below`, 'dim'));
        } else {
          cells.push(segment(' — see aiu -p for login command', 'dim'));
        }
      }
      for (const row of wrap(cells, inside, line.fields)) {
        const content = framed ? [segment(' '), ...padCell(row, inside), segment(' ')] : row;
        const text = paintLine(content, color, focused);
        result.push({ id: line.id, text: side + text + side });
      }
    }
    if (framed) result.push({ text: paintLine([edge('╰' + '─'.repeat(size - 2) + '╯')], color) });
  }
  for (const [index, command] of commands.entries()) {
    result.push({ text: `Command ${index + 1}:` }, { text: command });
  }
  if (!height || result.length <= height) return result;
  let excess = result.length - height;
  return result.filter(({ gap }) => !gap || excess-- <= 0);
}

function printPanels(panels: Panel[], options: PrintOptions): string {
  return renderPanels(panels, options).map(({ text }) => text).join('\n');
}

/** Keep account ids attached to sorted rows, even when a row takes several terminal lines. */
export function layoutOverview(usages: AccountUsage[], now: Date, options: OverviewOptions) {
  const advice = recommend(usages, now);
  const providers = [...new Set(usages.map((usage) => usage.account.provider))];
  const byProvider = (provider: ProviderId) => usages.filter((usage) => usage.account.provider === provider);
  const adviceFor = (provider: ProviderId) => advice.providers.find((entry) => entry.provider === provider);
  const width = options.width ?? Infinity;
  const sections = providers.map((provider) => providerSection(provider, byProvider(provider), adviceFor(provider), now, options));
  const nameWidth = Math.max(...sections.map((section) => section.name.length));
  const panels: Panel[] = !usages.length ? [] : [
    {
      title: 'Use now',
      hint: [],
      rows: providers.map((provider, i) => ({
        cells: useNowLine(sections[i]!.name.padEnd(nameWidth), adviceFor(provider), byProvider(provider), sections[i]!.burnable, now, options.activeIds),
      })),
    },
    {
      title: 'Accounts',
      hint: [activeMark, segment(' active  ', 'dim'), recommendedMark, segment(' recommended', 'dim')],
      rows: sectionLines(sections, width - 4),
    },
  ];
  if (options.tools?.length) panels.push(toolPanel(options.tools));
  const choices = sections.flatMap((section) => section.rows.map((row) => row.id!));
  const recommended = new Set(advice.providers.map((entry) => entry.accountId));
  return { panels, choices, recommended };
}

export function renderOverview(usages: AccountUsage[], now: Date, options: OverviewOptions & PrintOptions): string {
  return printPanels(layoutOverview(usages, now, options).panels, options);
}

export function renderPicker(
  panels: Panel[], color: ColorMode, width: number, height: number, selectedId?: string, status?: RefreshStatus,
): ScreenLine[] {
  return renderPanels(panels, { color, width, height, selectedId, status });
}

export function renderJson(
  usages: AccountUsage[], now: Date, tools: ToolStatus[] = [], activeIds?: ReadonlySet<string>, cliLoginEnds?: ReadonlyMap<string, Date>,
): string {
  const accounts = usages.map((usage) => {
    const id = accountId(usage.account);
    const cliLoginEndsAt = cliLoginEnds?.get(id)?.toISOString();
    const base = {
      id,
      provider: usage.account.provider,
      label: usage.account.label,
      status: usage.status,
      ...(activeIds ? { active: activeIds.has(id) } : {}),
      ...(cliLoginEndsAt ? { cliLoginEndsAt } : {}),
    };
    if (usage.status === 'error') {
      return { ...base, message: usage.message, ...(usage.hint ? { hint: usage.hint } : {}) };
    }
    return {
      ...base,
      ...(usage.plan ? { plan: usage.plan } : {}),
      ...(usage.loginEndsAt ? { loginEndsAt: usage.loginEndsAt.toISOString() } : {}),
      ...(usage.stale ? { stale: usage.stale, fetchedAt: usage.fetchedAt?.toISOString() } : {}),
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
