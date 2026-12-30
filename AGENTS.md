# AGENTS.md

Instructions for coding agents working in this repo. User-facing docs live in
[README.md](./README.md); the original design is in
[docs/superpowers/specs/2026-11-18-ai-usage-cli-design.md](./docs/superpowers/specs/2026-11-18-ai-usage-cli-design.md).

## Project

`aiu` is a macOS CLI (TypeScript, Node 24.2+, run directly from `src/cli.ts`)
that shows the usage limits of Claude, ChatGPT/Codex and Grok subscriptions
and switches CLI profiles. Each provider in `src/providers/` turns its unofficial
usage endpoint into the normalised `Limit` from `src/types.ts`. The interactive
picker in `src/picker.ts` and the printed table share the layout in `src/render.ts`,
which also formats JSON. `src/logins.ts` holds `aiu login`, adding an account
from the picker and renewing a login (`R`, or switching to an expired one).
`src/switch.ts` coordinates usage reauthorization,
the picker's minute refresh, profile verification in `src/profiles.ts` and
shell integration in `src/shell.ts`.
`src/tools.ts` checks the versions of the `claude`, `codex` and `grok` CLIs and runs their own
`update` for `aiu update`.

## Commands

```bash
pnpm install --frozen-lockfile  # install; also wires the Git hooks in .githooks/ (postinstall)
pnpm test               # vitest; also touches the real Keychain under service ai-usage-test
pnpm run setup:shell    # offer to enable account switching in zsh or bash
pnpm run typecheck      # tsc --noEmit
pnpm run hooks:doctor   # check that .githooks/ is wired in this worktree
pnpm run docs:examples  # redraw the README output images after changing the output
pnpm run docs:links     # relative links in docs/**/*.md; skips docs/superpowers
```

Use pnpm only: `npm install` and `npm ci` fail before they write anything
(`engines.npm` in `package.json` and `engine-strict=true` in `.npmrc`).

CI (`.github/workflows/ci.yml`) runs the doc-link check, the typecheck and
`pnpm audit --prod` on Linux, and `pnpm test` on macOS. Branch protection
on `main` requires its single `CI Passed` check. The pre-push hook
(`.githooks/pre-push`) is a fast subset of that: doc links, typecheck and
tests. The audit stays in CI, because it calls the npm registry. Keep every
step of the hook in CI too, and the docs-only patterns of both in line.

## Rules

- Secrets live only in macOS Keychain (service `ai-usage`), never in plain
  files, logs, error messages or process arguments. Writes go through
  `security -i` fed on stdin.
- Never use or refresh tokens owned by Claude Code or Codex. Each account has
  its own login, so `aiu` never logs those tools out.
- The Grok CLI login in `~/.grok/auth.json` is read-only. `aiu` sends its
  access token to the CLI's billing endpoint and never refreshes it or writes
  the file back: a refresh rotates the token and can sign the `grok` CLI out.
- Write rotated tokens back to Keychain before using the response.
- Leaving the picker aborts its usage requests, never a token refresh in
  flight: the rotated token must still reach Keychain.
- The picker's minute refresh asks only for the limits. It never runs the
  `claude`, `codex` or `grok` CLIs.
- Runs share limits through `src/usageCache.ts`, under the per-account lock.
  The file holds usage numbers only, never credentials, and failing to read or
  write it never fails a row. Saving or deleting a login removes its entry.
- One failing account renders as an error row; it never fails or hangs the
  whole command.
- The renderer knows only the normalised `Limit`, never a provider's response
  shape. Parsers tolerate unknown and missing fields.
- Tests never hit real endpoints; stub `fetch`. Shared fakes and builders live
  in `tests/helpers/` (`stubFetch`, `fakeToolDeps`, `usageBuilders`,
  `fakeLoginIO`, `tempDir`); extend them instead of writing a local copy.
- Code, identifiers, comments, CLI output and commit messages are in English.
  PR title, body and review comments are in Czech.
- Exception: `scripts/pr-review-comment.sh` (bundle `pr-review`),
  `scripts/hook-run-step.sh`, `hook-scope.sh`, `setup-hooks.sh`,
  `check-hooks.sh`, `ensure-hooks.sh` (bundle `git-hooks`) and
  `scripts/check-doc-links.cjs` (bundle `project-docs`) are 1:1 copies from
  dev-template and keep their Czech messages, so they can be updated by
  copying the new version. Don't edit them here.

## Work

New work starts as a GitHub issue, using the task or bug form in
`.github/ISSUE_TEMPLATE/`. Link the PR with `Related to #N`. Do not use
`Closes` or `Fixes`: the issue is closed by hand when the work is handed
over, not when the PR merges.

When the PR is marked ready, write the result and the PR link on the issue,
close it, and add `pr-open`. A partly done issue stays open. After the merge,
remove `pr-open`. If the PR is closed without merging, reopen the issue and
remove the label.

`needs-triage` means the report still needs checking. Take it off once the
issue says what was verified and what happens next.

`docs/superpowers/**` is a point-in-time record of how something was planned.
It is not a backlog, and the doc-link check skips it. This repo has no wiki.
Do not add `docs/tasks/` or `docs/bugs/`.

## Tests

Which levels this CLI requires, and which it leaves out on purpose, is in
[docs/testing-policy.md](./docs/testing-policy.md).

- A behavior change gets a regression test at the lowest level that can see
  it. That level is unit. Tests stub `fetch` and never call a provider.
- Before a PR: `pnpm test`, `pnpm run typecheck` and `pnpm run docs:links`.
  `pnpm audit --prod` runs in CI only.

## Git workflow

- Never commit directly to `main`; work goes on a branch and through a PR.
  Branch prefixes: `feature/`, `fix/`, `refactor/`, `docs/`.
- Commits are atomic (one logical change), in English, imperative mood
  (`add`, `fix`, `drop`, not `added` or `adding`).
- Never resolve a review comment silently. When you fix or reject one, reply
  in its thread with what changed and in which commit (or why it won't be
  fixed), then mark the thread resolved.

## Finishing

1. Run `pnpm test`, `pnpm run typecheck` and `pnpm run docs:links` on the final head.
2. **Done = an open non-draft PR** after implementation, verification and
   review; a draft still in progress is not done. Open the PR as a draft
   (`gh pr create --draft`). Once the checks pass, run the
   [PR review](./docs/agents/pr-review.md): a reviewer in a fresh context goes
   through the change, you fix the findings on the same branch and post the
   result as one PR comment. Only then `gh pr ready`; that hands the PR over.
   While a P1 stays open, the PR stays a draft.
3. Agent instructions (`docs/agents/`) are in English; the review comment
   they produce is in Czech.
