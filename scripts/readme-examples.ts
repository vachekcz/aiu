/**
 * Renders the picker and the static overview as terminal-style SVGs in docs/examples/,
 * so the README shows the colours GitHub strips from code blocks.
 * Run `pnpm run docs:examples` after changing the output; tests/readme-examples.test.ts fails while the
 * committed SVGs are out of date.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pickAccount } from '../src/picker.ts';
import { renderOverview } from '../src/render.ts';
import type { ToolStatus } from '../src/tools.ts';
import type { AccountUsage } from '../src/types.ts';
import { terminal } from '../tests/helpers/terminal.ts';
import { usageBuilders } from '../tests/helpers/usage.ts';

export const NOW = new Date('2026-11-19T19:42:00Z');
const DAY = 24;
const { session, week, fable, astra, ok, failed } = usageBuilders(NOW);
const chatgptWeek = (percent: number, hours: number | null) => week(percent, hours, 'Week');

// Deadlines shared by the examples: one account resets within a day, one in 4 days, one in almost 7.
const SOON = 22 + 18 / 60;
const MID = 4 * DAY + 18 / 60;
const LATE = 6 * DAY + 19 + 18 / 60;
const SESSION = 4 + 38 / 60;
const CHATGPT = DAY + 37 / 60;

export interface Example {
  file: string;
  usages: AccountUsage[];
  activeIds: string[];
  tools?: ToolStatus[];
  interactive?: boolean;
}

const TYPICAL: Example = {
  file: 'typical.svg',
  activeIds: ['claude/team@example.com', 'chatgpt/pro@example.com', 'grok/me@example.com'],
  usages: [
    ok('claude', 'work@example.com', [session(3, SESSION), week(9, LATE), fable(0, LATE)]),
    ok('claude', 'team@example.com', [session(0, null), week(79, MID), fable(100, MID)]),
    ok('claude', 'me@example.com', [session(20, SESSION), week(78, SOON), fable(100, SOON)]),
    ok('chatgpt', 'pro@example.com', [chatgptWeek(100, CHATGPT), astra('blocked', CHATGPT)]),
    // 16 + 6 = 22: the note is the Week bar split by product, not two more limits.
    ok('grok', 'me@example.com', [{ ...week(22, 4 * DAY + 2, 'Week'), detail: 'Grok Build 16 % · Grok Bot 6 %' }]),
  ],
};

const TOOLS: ToolStatus[] = [
  { id: 'claude', installed: '2.1.330', latest: '2.1.341', updateAvailable: true },
  { id: 'codex', installed: '0.171.0', latest: '0.173.0', updateAvailable: true },
  { id: 'grok', installed: '1.0.89', latest: '1.0.89', updateAvailable: false },
];

export const EXAMPLES: Example[] = [
  { ...TYPICAL, file: 'picker.svg', interactive: true, tools: TOOLS },
  TYPICAL,
  {
    file: 'session-full.svg',
    activeIds: ['claude/me@example.com', 'chatgpt/pro@example.com'],
    usages: [
      ok('claude', 'me@example.com', [session(100, SESSION), week(78, SOON), fable(100, SOON)]),
      ok('claude', 'team@example.com', [session(0, null), week(79, MID), fable(100, MID)]),
      ok('claude', 'work@example.com', [session(3, SESSION), week(9, LATE), fable(0, LATE)]),
      ok('chatgpt', 'pro@example.com', [chatgptWeek(35, CHATGPT), astra(20, CHATGPT)]),
    ],
  },
  {
    file: 'weekly-used-up.svg',
    activeIds: ['claude/team@example.com'],
    usages: [
      ok('claude', 'me@example.com', [session(30, 2.4), week(60, SOON), fable(100, SOON)]),
      ok('claude', 'team@example.com', [session(0, null), week(100, MID), fable(100, MID)]),
      ok('claude', 'work@example.com', [session(3, SESSION), week(9, LATE), fable(0, LATE)]),
    ],
  },
  {
    file: 'lapse-risk.svg',
    activeIds: ['claude/me@example.com'],
    usages: [
      ok('claude', 'work@example.com', [session(3, SESSION), week(9, LATE), fable(0, LATE)]),
      ok('claude', 'me@example.com', [session(10, 4), week(35, 9), fable(40, 9)]),
      ok('claude', 'team@example.com', [session(0, null), week(30, 40), fable(100, 40)]),
    ],
  },
  {
    file: 'nothing-usable.svg',
    activeIds: ['claude/me@example.com', 'chatgpt/pro@example.com'],
    usages: [
      ok('claude', 'me@example.com', [session(100, SESSION), week(78, SOON), fable(100, SOON)]),
      ok('claude', 'team@example.com', [session(0, null), week(100, MID), fable(100, MID)]),
      ok('claude', 'work@example.com', [session(100, 2.2), week(40, LATE), fable(15, LATE)]),
      ok('chatgpt', 'pro@example.com', [chatgptWeek(35, CHATGPT), astra(20, CHATGPT)]),
    ],
  },
  {
    file: 'errors.svg',
    activeIds: ['claude/team@example.com', 'chatgpt/pro@example.com'],
    usages: [
      ok('claude', 'me@example.com', [session(20, SESSION), week(78, SOON), fable(100, SOON)]),
      failed('claude', 'team@example.com', 'Login expired', 'aiu login claude --name team@example.com'),
      ok('claude', 'work@example.com', [session(3, SESSION), week(30, null), fable(0, null)]),
      ok('chatgpt', 'pro@example.com', [chatgptWeek(35, CHATGPT), astra(20, CHATGPT)]),
      failed('grok', 'main', 'Unavailable (blocked)'),
    ],
  },
  {
    file: 'tools.svg',
    activeIds: ['claude/me@example.com', 'chatgpt/pro@example.com'],
    usages: [
      ok('claude', 'me@example.com', [session(20, SESSION), week(78, SOON), fable(100, SOON)]),
      ok('chatgpt', 'pro@example.com', [chatgptWeek(35, CHATGPT), astra(20, CHATGPT)]),
    ],
    tools: TOOLS,
  },
];

// ---------- ANSI to SVG ----------

const FONT_SIZE = 13;
const CHAR_WIDTH = 7.8;
const LINE_HEIGHT = 19;
const PADDING = 16;
const FOREGROUND = '#d5dbd7';

interface Run {
  column: number;
  text: string;
  color: string;
  bold: boolean;
}

interface Highlight {
  column: number;
  length: number;
  color: string;
}

const hex = (value: string) => Number(value).toString(16).padStart(2, '0');

/**
 * Splits one line of the renderer's 24-bit output into styled runs, tracking the column each run starts
 * at. The colours come from the escape codes themselves, so the images show exactly what the CLI prints.
 */
function runsOf(line: string) {
  const runs: Run[] = [];
  const highlights: Highlight[] = [];
  let color = FOREGROUND;
  let background: Highlight | undefined;
  let bold = false;
  let column = 0;
  for (const part of line.split(/(\x1b\[[\d;]+m)/)) {
    const code = part.match(/^\x1b\[([\d;]+)m$/)?.[1];
    if (code !== undefined) {
      const rgb = code.match(/^([34]8);2;(\d+);(\d+);(\d+)$/);
      if (code === '0' || code === '22;39') {
        [color, bold] = [FOREGROUND, false];
        if (code === '0') background = undefined;
      } else if (code === '1') bold = true;
      else if (rgb) {
        const value = `#${hex(rgb[2]!)}${hex(rgb[3]!)}${hex(rgb[4]!)}`;
        if (rgb[1] === '48') {
          background = { column, length: 0, color: value };
          highlights.push(background);
        } else color = value;
      } else throw new Error(`unexpected escape code ${JSON.stringify(code)}: render with color 'truecolor'`);
      continue;
    }
    if (part.length === 0) continue;
    runs.push({ column, text: part, color, bold });
    if (background) background.length += part.length;
    column += part.length;
  }
  return { runs, highlights };
}

const escapeXml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Each path has just one starting point. A second move leaves a dot with square line caps.
function borderPath(text: string, left: number, top: number): string {
  const radius = CHAR_WIDTH / 2;
  const y = LINE_HEIGHT / 2;
  const start = (offset: number) => `M${(left + offset).toFixed(1)} ${top + y}`;
  if (text.startsWith('─')) return `${start(0)}h${(text.length * CHAR_WIDTH).toFixed(1)}`;
  if (text === '│') return `M${(left + radius).toFixed(1)} ${top}v${LINE_HEIGHT}`;
  const dx = text === '╭' || text === '╰' ? radius : -radius;
  const direction = text === '╭' || text === '╮' ? 1 : -1;
  return `${start(radius + dx)}q${-dx} 0 ${-dx} ${direction * radius}v${direction * (y - radius)}`;
}

/**
 * Every run gets its own x and a fixed textLength, so columns line up whatever monospace font the
 * viewer falls back to, including for the block and arrow characters.
 */
export function toSvg(ansi: string): string {
  const lines = ansi.split('\n');
  const columns = Math.max(...lines.map((line) => line.replace(/\x1b\[[\d;]+m/g, '').length));
  const width = Math.ceil(columns * CHAR_WIDTH + 2 * PADDING);
  const height = Math.ceil(lines.length * LINE_HEIGHT + 2 * PADDING - (LINE_HEIGHT - FONT_SIZE));
  const rows = lines.map(runsOf);
  const highlights = rows.flatMap(({ highlights }, row) =>
    highlights.map(({ column, length, color }) => {
      const x = (PADDING + column * CHAR_WIDTH).toFixed(1);
      return `<rect x="${x}" y="${PADDING + row * LINE_HEIGHT - 3}" width="${(length * CHAR_WIDTH).toFixed(1)}" height="${LINE_HEIGHT}" fill="${color}"/>`;
    }),
  );
  // Each word is placed on its own column: renderers that collapse spaces then cannot shift the rest.
  const content = rows.flatMap(({ runs }, row) =>
    runs.flatMap((run) =>
      [...run.text.matchAll(/(─+|[╭╮╰╯│])|[^\s─╭╮╰╯│]+/g)].map((word) => {
        const x = (PADDING + (run.column + word.index) * CHAR_WIDTH).toFixed(1);
        const top = PADDING + row * LINE_HEIGHT - 3;
        if (word[1]) {
          return `<path d="${borderPath(word[1], Number(x), top)}" stroke="${run.color}" stroke-linecap="square" fill="none"/>`;
        }
        const y = (top + FONT_SIZE).toFixed(1);
        const length = (word[0].length * CHAR_WIDTH).toFixed(1);
        const weight = run.bold ? ' font-weight="700"' : '';
        return `<text x="${x}" y="${y}" textLength="${length}" lengthAdjust="spacingAndGlyphs" fill="${run.color}"${weight}>${escapeXml(word[0])}</text>`;
      }),
    ),
  );
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect width="${width}" height="${height}" rx="8" fill="#121614"/>`,
    ...highlights,
    `<g font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace" font-size="${FONT_SIZE}">`,
    ...content,
    '</g>',
    '</svg>',
    '',
  ].join('\n');
}

export async function renderExample({ usages, activeIds, tools, interactive }: Example): Promise<string> {
  const active = new Set(activeIds);
  if (!interactive) return toSvg(renderOverview(usages, NOW, { color: 'truecolor', activeIds: active, tools }));

  const tty = terminal();
  tty.output.rows = 40; // Show the entire picker, including Tools and the keyboard shortcuts.
  // A picker that loaded its limits 24 s ago. It closes long before the next load is due.
  const loadedAt = new Date(NOW.getTime() - 24_000);
  const live = {
    intervalMs: 60_000,
    now: () => NOW,
    load: async () => { throw new Error('The example never reloads'); },
  };
  const data = { usages, activeIds: active, updatedAt: loadedAt, checkedAt: loadedAt };
  const picking = pickAccount(data, NOW, 'truecolor', { ...tty.streams, tools, live, addable: ['claude', 'chatgpt', 'grok'] });
  tty.input.end('q');
  await picking;
  // Keep the colours, dropping the screen, cursor and line-clearing commands.
  return toSvg(tty.readOutput().replace(/\x1b\[\??\d*[hlHJK]/g, ''));
}

export const EXAMPLES_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'examples');

if (import.meta.main) {
  mkdirSync(EXAMPLES_DIR, { recursive: true });
  for (const example of EXAMPLES) {
    writeFileSync(join(EXAMPLES_DIR, example.file), await renderExample(example));
    console.log(`wrote docs/examples/${example.file}`);
  }
}
