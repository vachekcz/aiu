# Picker Auto-Refresh Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The picker loads the limits again every 60 s (and on Space) and shows the age of its data and the countdown to the next load in the top border of the first panel.

**Architecture:** The picker owns a one-second timer and asks a `load` callback for new data; it never fetches itself. `pickAndSwitch` supplies that callback: it reloads the usage state, merges it with the rows on screen (a transient error keeps the old row) and mutates the shared `UsageState`, so a later switch or reauthorization sees what the picker shows. The renderer formats the status and fits it into the border.

**Tech Stack:** TypeScript on Node 24.2+, vitest with fake timers. No new dependency.

**Spec:** `docs/superpowers/specs/2026-12-23-picker-auto-refresh-design.md`

## Global Constraints

- Interval: `60_000` ms. Tick: `1_000` ms.
- Texts, exactly: `Updated 24s ago · refresh in 36s`, `24s old · next 36s`, `Refreshing…`, `Refresh failed · data 3m 12s old · retry in 48s`, `failed · 3m 12s old`, `Space Refresh`, `Could not refresh claude/work: Timed out`.
- Durations: `24s`, `3m 12s`, `1h 5m`; never negative.
- The status never changes the frame width. Without the `live` option the picker behaves and prints exactly as before.
- A token refresh is never aborted. Only usage requests take the picker's abort signal.
- Tests stub everything: no real endpoint, no real timer wait. Code, comments and CLI text in English.

## Review Focus

1. The terminal is too small or the top border is scrolled out of view while the countdown ticks: nothing is written over `Enlarge terminal` or over the account rows. (Task 4)
2. A load resolves after the picker closed: its result is ignored, nothing is written to the restored terminal, no timer is left. (Task 4)
3. New data no longer contains the selected account, or contains no account at all: the cursor falls back as on start and no key crashes. (Task 4)
4. `load` rejects although its contract says it never does: the picker stays open, keeps its rows and shows the failed state. (Task 4)
5. The clock jumps (laptop sleep): one load starts at once, the age reads in hours and no countdown goes negative. (Tasks 1 and 4)

---

### Task 1: Status in the top border

**Files:**
- Modify: `src/render.ts` (`renderPanels`, `renderPicker`)
- Test: `tests/render.test.ts`

**Interfaces:**
- Produces:
  ```ts
  /** Freshness of the picker's data. nextMs is null while a load is running. */
  export interface RefreshStatus { ageMs: number; nextMs: number | null; failed: boolean }
  export function formatElapsed(ms: number): string; // 24s, 3m 12s, 1h 5m; below zero reads 0s
  export function renderPicker(panels, color, width, height, selectedId?, status?: RefreshStatus): ScreenLine[];
  ```

- [ ] **Step 1: Failing tests** in `tests/render.test.ts`, a `describe('picker refresh status')` built on `layoutOverview` + `renderPicker` with `color: 'none'`:
  - `formatElapsed`: `24_000 → '24s'`, `192_000 → '3m 12s'`, `3_900_000 → '1h 5m'`, `-5 → '0s'`, `59_999 → '59s'`.
  - wide frame, `{ ageMs: 24_000, nextMs: 36_000, failed: false }`: first line matches `/^╭─ Use now ─+ Updated 24s ago · refresh in 36s ─╮$/`.
  - `nextMs: null`: first line contains ` Refreshing… ─╮`.
  - `failed: true`, `ageMs: 192_000`, `nextMs: 48_000`: contains `Refresh failed · data 3m 12s old · retry in 48s`.
  - width 44: first line contains `24s old · next 36s` and not `Updated`; failed at the same width: `failed · 3m 12s old`.
  - width 20: first line has no status and still ends with `╮`.
  - every line of a status frame has the same length as the frame without a status (same width input), and `nextMs: 300` reads `1s` (rounded up).
  - with `color: 'truecolor'` the failed frame holds the yellow code before `Refresh failed` and the cyan code before `Refreshing…`.
- [ ] **Step 2:** `npx vitest run tests/render.test.ts`: the new tests fail on the missing export.
- [ ] **Step 3: Implement.** `renderPanels` takes the alternatives of the first panel's hint (widest first) and uses the first one that passes the existing fit rule `cellWidth(hint) + 3 <= room`; `natural` keeps using the panel's own hint, so the status cannot widen the frame. Age is floored, the countdown is rounded up.
- [ ] **Step 4:** the render tests pass.
- [ ] **Step 5: Commit** `Show the refresh status in the picker's top border`.

### Task 2: Abortable usage requests

**Files:**
- Modify: `src/collect.ts` (`CollectDeps`, `fetchAccount`), `src/providers/grokCli.ts` (`GrokCliDeps`, `fetchUsage`)
- Test: `tests/collect.test.ts`, `tests/providers/grokCli.test.ts`

**Interfaces:**
- Produces: `CollectDeps.signal?: AbortSignal` and `GrokCliDeps.signal?: AbortSignal`. When set, each usage request gets `AbortSignal.any([AbortSignal.timeout(timeoutMs), signal])`. `provider.refresh` keeps its own timeout signal.

- [ ] **Step 1: Failing tests.**
  - collect: a provider whose `fetchUsage` waits for its signal's `abort` event and then rejects; abort the `deps.signal` after 10 ms; the row is an error within the test timeout and long before `timeoutMs: 5_000`.
  - collect: a provider that needs a token refresh, aborted while `refresh` runs: `refreshSignals[0].aborted` is `false`, the rotated credentials are in the store, the row is an error.
  - grokCli: `collectGrokCliUsage` with an already aborted `signal` passes an aborted signal to `deps.fetch`.
- [ ] **Step 2:** run both files; the new tests fail.
- [ ] **Step 3: Implement** as in Interfaces.
- [ ] **Step 4:** both files pass.
- [ ] **Step 5: Commit** `Let a caller abort usage requests but not token refreshes`.

### Task 3: Freshness of the usage state

**Files:**
- Modify: `src/switch.ts` (`UsageState`, `selectAccount`), `src/cli.ts` (`loadUsage`)
- Test: `tests/switch.test.ts` (new)

**Interfaces:**
- Produces:
  ```ts
  export interface UsageState {
    usages: AccountUsage[]; activeIds: ReadonlySet<string>; tools: ToolStatus[]; manualLogins: ReadonlyMap<string, string>;
    /** When each row was fetched. A refresh that fails for a row leaves its older time. */
    fetchedAt: ReadonlyMap<string, Date>;
    /** When the limits were last requested, successfully or not. */
    checkedAt: Date;
  }
  /** New rows win, except that a row with limits survives an error that does not ask for a login. Tools are kept. */
  export function mergeRefresh(previous: UsageState, fresh: UsageState): { state: UsageState; failure?: string };
  /** When the oldest row on screen was fetched; checkedAt when there is no row. */
  export function oldestFetch(state: UsageState): Date;
  ```
- `loadUsage` stamps every row and `checkedAt` with one `deps.now()` taken after the requests settle. `selectAccount` stamps the reauthorized row with `deps.now()`.

- [ ] **Step 1: Failing tests** for `mergeRefresh`, rows built with `usageBuilders`:
  - ok → ok: new row, new time.
  - ok → error without `loginRequired` (`Timed out`): old row and old time kept, `failure` is `Could not refresh claude/work: Timed out`, `checkedAt` is the fresh one.
  - two such rows: `failure` is `Could not refresh 2 accounts. claude/work: Timed out`.
  - ok → error with `loginRequired`: replaced, no failure.
  - error → error and error → ok: replaced, no failure.
  - an account missing from `fresh` disappears; a new one appears; the order is that of `fresh`.
  - `tools` come from `previous`; `activeIds` and `manualLogins` from `fresh`.
  - `oldestFetch` returns the earliest time, and `checkedAt` for an empty state.
- [ ] **Step 2:** `npx vitest run tests/switch.test.ts` fails on the missing export.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** `npm test` and `npm run typecheck` pass (the existing CLI tests still do).
- [ ] **Step 5: Commit** `Track when each usage row was fetched and merge a refresh into it`.

### Task 4: Live picker

**Files:**
- Modify: `src/picker.ts`
- Test: `tests/picker.test.ts`

**Interfaces:**
- Consumes: `RefreshStatus`, `renderPicker(..., status)` from Task 1.
- Produces:
  ```ts
  /** What a load returns: the rows to show and how fresh they are. */
  export interface PickerData {
    usages: AccountUsage[]; activeIds: ReadonlySet<string>; manualLogins?: ReadonlyMap<string, string>;
    updatedAt: Date;   // when the oldest row was fetched
    checkedAt: Date;   // when the limits were last requested
    failure?: string;  // why some rows were left alone
  }
  export interface LiveRefresh {
    intervalMs: number; now: () => Date; updatedAt: Date; checkedAt: Date;
    /** Never rejects by contract. The signal aborts when the picker closes. */
    load: (signal: AbortSignal) => Promise<PickerData>;
  }
  // PickerOptions gains: live?: LiveRefresh
  ```
- Rules: failed means `updatedAt < checkedAt`. The next load is due at `checkedAt + intervalMs`; overdue on open loads at once. A tick repaints only changed lines (`\x1b[<row>;1H\x1b[2K<line>`); keys, resizes and new data repaint the whole frame as today. With `live`, the layout uses `live.now()` and is rebuilt after every load.

- [ ] **Step 1: Failing tests** in a `describe('live refresh')` with `vi.useFakeTimers({ now })`, `live.now = () => new Date()` and a `load` mock:
  - shows `Updated 0s ago · refresh in 60s` and `Space Refresh` in the footer; after `advanceTimersByTimeAsync(1_000)` the output since the last read holds `Updated 1s ago · refresh in 59s` and no account label (only the changed line is written).
  - after 60 s `load` is called once with an `AbortSignal`; while it is pending the border reads `Refreshing…`; when it resolves with a row at 55 % the frame shows 55 % and `Updated 0s ago`.
  - Space loads at once; Space during a pending load does not call `load` again.
  - new data that reorders the rows keeps `❯` on the same account; Enter then returns that id.
  - new data without the selected account falls back to the recommendation; new data with no rows leaves `↑↓ Move  Space Refresh  Q Quit  Esc Cancel` and arrow keys do not throw. *(Review Focus 3)*
  - `failure` in the result: border `Refresh failed · data 1m 0s old · retry in 1m 0s`, the notice line holds the failure text, an arrow key clears it; a later clean load clears the failed state.
  - `load` rejects with `new Error('boom')`: rows stay, border shows the failed state, notice `Could not refresh: boom`, the next load is due 60 s later. *(Review Focus 4)*
  - `q` during a pending load: resolves `null`, the signal is aborted, `vi.getTimerCount()` is 0; resolving the load afterwards writes nothing more. *(Review Focus 2)*
  - 20 columns: ticks write nothing after `Enlarge terminal`; a 38×8 screen scrolled to the last account: a tick writes nothing. *(Review Focus 1)*
  - opened with `checkedAt` 3 h in the past: `load` is called at once and exactly once; before it resolves the border reads `Refreshing…`. *(Review Focus 5)*
  - a 38-column footer drops `Space Refresh` and no line exceeds 37 characters; Space still loads.
  - without `live`: no timer (`vi.getTimerCount()` is 0 while open) and Space does nothing.
- [ ] **Step 2:** `npx vitest run tests/picker.test.ts`: the new tests fail.
- [ ] **Step 3: Implement.** Keep one `view` (rows, layout, choices, status text) rebuilt by a single function; reuse the notice sanitiser for failure texts.
- [ ] **Step 4:** the picker tests pass, old and new.
- [ ] **Step 5: Commit** `Refresh the picker on a timer and on Space`.

### Task 5: Wire the refresh into the CLI

**Files:**
- Modify: `src/switch.ts` (`pickAndSwitch`, `switchCommand`), `src/cli.ts` (`loadUsage`, `showUsage`, `CliDeps.grokCli`, `USAGE`)
- Test: `tests/cli.test.ts`

**Interfaces:**
- Consumes: Tasks 2–4.
- Produces: `interface Reload { signal: AbortSignal; activeIds: ReadonlySet<string> }` and `pickAndSwitch(deps, state, reauthorize, reload?: (context: Reload) => Promise<UsageState>)`; `load` of `switchCommand` and `loadUsage` take a trailing `reload?: Reload`; `CliDeps.grokCli: (home: string, signal?: AbortSignal) => …`. `REFRESH_INTERVAL_MS = 60_000` in `src/switch.ts`. The live `load` merges with `mergeRefresh`, mutates `state` in place and returns the state it holds when the signal is already aborted.
- A reload reuses `reload.activeIds` for Claude and Codex instead of calling `activeAccounts`, which runs `claude auth status` and the Codex status check. The Grok mark still follows the first Grok CLI row.
- `USAGE` gains `Space        Load the limits again now` and `The picker loads the limits again every minute.`

- [ ] **Step 1: Failing tests** in `describe('aiu switch')`:
  - `pick` receives `live` with `intervalMs: 60_000`, `updatedAt` and `checkedAt` equal to `NOW`; calling `live.load(new AbortController().signal)` after the provider's percentage changed returns the new percentage, runs no `--version` command and no profile check, and a second `pick` call (after `reauthorize`) gets the merged rows.
  - `aiu switch codex`: `live.load` returns only the ChatGPT row.
  - a provider that starts throwing `new Error('Offline')`: `live.load` returns the old limits and `failure: 'Could not refresh claude/other: Offline'` (the row whose fetch failed), and `updatedAt` stays `NOW` while the clock moved on.
  - `live.load` with an aborted signal returns the rows unchanged even though the provider now reports other limits.
  - after a reauthorization at a later clock, the second `pick` call's `live.updatedAt` is still the first load time and `checkedAt` unchanged.
  - `-h` mentions `Space` and `every minute`.
- [ ] **Step 2:** `npx vitest run tests/cli.test.ts`: the new tests fail.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** `npm test` and `npm run typecheck` pass.
- [ ] **Step 5: Commit** `Reload the limits behind the picker every minute`.

### Task 6: README and its picker image

**Files:**
- Modify: `scripts/readme-examples.ts` (`renderExample` passes `live` with `now: () => NOW`, `updatedAt` and `checkedAt` 24 s before `NOW`, `intervalMs: 60_000`), `README.md`, `docs/examples/picker.svg` (regenerated)
- Test: `tests/readme-examples.test.ts` (existing drift test)

- [ ] **Step 1:** change the script, run `npx vitest run tests/readme-examples.test.ts`: it fails on `picker.svg`.
- [ ] **Step 2:** `npm run docs:examples`; the test passes; only `picker.svg` changed.
- [ ] **Step 3:** README: where the picker is introduced, say that it loads the limits again every minute, what the top border shows, that **Space** loads at once, that a failed load keeps the last good data, and that a refresh is a read of the usage endpoints and uses no model quota.
- [ ] **Step 4:** `npm test`, `npm run typecheck`, `npm run docs:links` pass.
- [ ] **Step 5: Commit** `Document the picker's auto-refresh`.
