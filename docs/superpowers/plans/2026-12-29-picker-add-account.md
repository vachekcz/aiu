# Add an Account from the Picker: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Pressing A in the picker adds an account and returns to the picker with the cursor on it.

**Architecture:** The picker only offers the services and returns an `add` action. `pickAndSwitch` runs the login it is given, reloads the usage state and reopens the picker, the same way it does for a reauthorization. The login itself lives in `src/cli.ts` next to `login` and shares its saving step.

**Tech Stack:** TypeScript on Node 24.2+, vitest. No new dependency.

**Spec:** `docs/superpowers/specs/2026-12-29-picker-add-account-design.md`

## Global Constraints

- Texts, exactly: `A Add`, `Q Quit`, `Add account:  1 Claude  2 ChatGPT  3 Grok  Esc Back`, `No accounts yet. Press A to add one.`, `✓ Added <id>.`, `✓ Renewed the login of <id>.`
- Every footer line fits the terminal width, down to 38 columns.
- `aiu login` keeps its behaviour and its output.
- Error text of a failed login never repeats the provider's message (as in `reauthorize`).
- Tests stub everything. Code, comments and CLI text in English.

## Review Focus

1. The browser is signed in as an account that is already added: nothing is overwritten without an answer. (Task 3)
2. Esc while the terminal is too small for the menu quits, as the screen says. (Task 1)
3. A load finishes while the services are offered: the menu stays and no key is lost. (Task 1)
4. The added account is the one the CLI is signed in to: it comes back marked active. (Task 2)
5. Ctrl+C in the label question, not in the browser step: back in the picker, nothing saved. (Task 3)

---

### Task 1: The picker offers the services

**Files:** Modify `src/picker.ts`, `src/render.ts` (`layoutOverview`). Test `tests/picker.test.ts`.

**Interfaces, produces:**

```ts
export type PickerAction =
  | { action: 'switch' | 'reauthorize'; id: string }
  | { action: 'add'; provider: ProviderId; id?: string }; // id: the row to come back to
interface PickerOptions { /* … */ addable?: readonly ProviderId[] } // unset or empty: no A
```

- [ ] **Step 1: Failing tests.** `A` shows the menu and `2` returns `{ action: 'add', provider: 'chatgpt', id }`; `ě` does the same; Esc returns to the normal footer and the picker stays open; Q quits from the menu; one addable service returns at once; without `addable` the key and the hint are absent; no accounts with `addable` stays open with the `No accounts yet` line, without the two overview panels and without `❯`; 80 columns keep one footer line and every footer line fits 38 columns; Esc on a too small screen quits; a finished load keeps the menu.
- [ ] **Step 2:** `npx vitest run tests/picker.test.ts`: the new tests fail.
- [ ] **Step 3: Implement.** The key handler of the picker decides about Esc and Q; `runPicker` keeps Ctrl+C and Ctrl+D. The menu packs its hints greedily into lines of the given width. `layoutOverview` returns only the tools panel when there is no usage, and then no refresh status is drawn. The service names come from `render.ts`.
- [ ] **Step 4:** the picker, render and README image tests pass.
- [ ] **Step 5: Commit** `Offer adding an account in the picker`.

### Task 2: Run the login and come back

**Files:** Modify `src/switch.ts`, `src/cli.ts` (`showUsage`, `main`). Test `tests/cli.test.ts`.

**Interfaces, produces:**

```ts
export interface Logins {
  reauthorize: Reauthorize;
  /** Resolves with the account and the line that says what happened. */
  add: (provider: ProviderId) => Promise<{ id: string; notice: string }>;
  services: readonly ProviderId[];
}
export function pickAndSwitch(deps, state, logins: Logins, reload: (context?: Reload) => Promise<UsageState>): Promise<number>;
```

- [ ] **Step 1: Failing tests.** The second `pick` call gets the new row with limits, `selectedId`, the notice and a fresh active mark; `aiu switch claude` passes `addable: ['claude']`; `aiu` and `aiu switch` without accounts open the picker in a terminal and quit with 0, while a pipe, `-p` and `switch --auto` print what they did.
- [ ] **Step 2:** they fail.
- [ ] **Step 3: Implement.** A reload without a context checks the active profiles again. Merge it with `mergeRefresh`, so a row that fails keeps its limits.
- [ ] **Step 4:** they pass.

### Task 3: The login with its questions

**Files:** Modify `src/cli.ts`. Test `tests/cli.test.ts`.

**Interfaces, produces:** `addAccount(deps, providerId): Promise<{ id: string; notice: string }>`, `saveLogin(deps, account, result): Promise<boolean>` (true when the account is new; used by `login` too), `cancellable(run)` (Ctrl+C as an `AbortSignal`; used by `reauthorize` too).

- [ ] **Step 1: Failing tests.** New e-mail: saved under the e-mail. Known e-mail: Enter renews it, a label adds a second account and leaves the first login alone, a label of a foreign account and an invalid one are asked again. A different subscription is not renewed. Several accounts with the e-mail: no default. Grok: label first, then the login. Cancelled question, failed login and failed save: nothing stored, picker back on the same row, no provider message in the notice.
- [ ] **Step 2:** they fail.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** `pnpm test` and `pnpm run typecheck` pass.
- [ ] **Step 5: Commit** `Add an account from the picker` (tasks 2 and 3).

### Task 4: Documentation

**Files:** Modify `README.md`, `src/cli.ts` (`USAGE`), `scripts/readme-examples.ts`, `docs/examples/picker.svg`. Test `tests/cli.test.ts` (help).

- [ ] **Step 1:** `A` in the help, the key table, Quick start and `Usage logins`; the example picker passes `addable`; `pnpm run docs:examples`.
- [ ] **Step 2:** `pnpm test`, `pnpm run typecheck`, `pnpm run docs:links`.
- [ ] **Step 3: Commit** `Document adding an account from the picker`.
