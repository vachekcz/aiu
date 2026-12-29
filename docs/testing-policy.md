# Testing policy

Which test levels this CLI requires, and which it leaves out on purpose.
How to run them is in [AGENTS.md](../AGENTS.md#commands).

**Reviewed:** 2026-12-29 · **Applies to:** main

## Layers

| Layer | Present? | Where |
|---|---|---|
| CLI | yes | `src/` |
| Frontend (UI in a browser) | no | |
| Backend / API server | no | providers call unofficial usage endpoints; nothing listens |
| Database | no | account list in a JSON file; secrets in the macOS Keychain |
| Schema migrations | no | |
| Background jobs | no | |
| External integrations | yes | Claude, ChatGPT and Grok usage endpoints, plus the `claude`, `codex` and `grok` CLIs. Tests stub `fetch` and never call them. |
| Public URL / SEO | no | |

## Required levels

A required level has a gate in CI. A check that runs only on a laptop does not count.

| Level | Required? | Why | CI gate | Command |
|---|---|---|---|---|
| Lint + format | no | see exceptions | | |
| Typecheck | yes | TypeScript | Typecheck | `pnpm run typecheck` |
| Unit | yes | parsing, recommendation, rendering, OAuth, Keychain | Unit Tests | `pnpm test` |
| Integration (API + DB) | no | no server and no database | | |
| E2E (Playwright) | no | no UI | | |
| Migration check | no | no schema | | |
| Dependency audit | yes | production dependencies and the pnpm version pinned in `packageManager`; there are no production dependencies yet, so today it checks only pnpm | Typecheck | `pnpm audit --prod` |
| Doc links | yes | Markdown under `docs/` | Doc links | `pnpm run docs:links` |
| Smoke after deploy | no | no production deploy | | |
| Visual check | no | README images are regenerated and asserted by a unit test | Unit Tests | `pnpm run docs:examples` |

**Coverage target:** no number. Each behavior has a regression test at the lowest level that can see it.

## Where a new test goes

- **Unit.** Parsing, the burn order, rendering, CLI arguments, OAuth PKCE, Keychain argument shapes. A provider change gets a fixture in `tests/fixtures/` and a parser test. No live HTTP.
- **Keychain.** `tests/store/keychain.test.ts` talks to the real `security` tool. That is why the unit job runs on macOS. It is still a unit test, not a separate layer. Each run uses its own item names, so runs in several worktrees do not clash. A run killed midway leaves its test items behind. With no other test run in progress, remove them with `while security delete-generic-password -s ai-usage-test >/dev/null 2>&1; do :; done`.
- **README images.** `tests/readme-examples.test.ts` checks the committed SVGs. Redraw them with `pnpm run docs:examples` in the same change.

## When E2E is required

Never, while the tool is a terminal CLI.

## Exceptions

A skipped required level counts only with a row here.

| Level | Why it is skipped | What covers it instead | Revisit when |
|---|---|---|---|
| Lint + format | no ESLint or Prettier; the tree is small and review plus the typecheck hold the style | typecheck and PR review | a formatter is added |
| Integration | no API server and no database | unit tests with `fetch` stubbed | a server or a real database appears |
| E2E | no browser UI | unit tests of `render` and the CLI | a UI appears |
| Migration check | no schema | | a database appears |
| Smoke after deploy | the CLI is installed from a clone, not deployed | | a production URL exists |
| Audit of dev dependencies | users never run them, and a new advisory would block an unrelated PR | Dependabot security updates | `aiu` starts using one at run time |
| Dependency audit on pre-push | a registry call, or a new advisory, would block an unrelated push | the Typecheck job in CI | |

## Flaky tests

A flaky test is a bug. Do not skip it to make the suite green. CI does not retry Vitest. The Keychain tests need macOS and the `security` tool.
