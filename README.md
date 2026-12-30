# aiu — AI subscription usage and account switching

See how much time and usage you have left on **Claude, ChatGPT/Codex and Grok**.
`aiu` recommends an account for each service and lets you switch CLI profiles from
the same terminal window. It runs on macOS and uses your subscription logins.

![Interactive aiu picker with a cursor on the recommended Claude account, a check mark on the active profile, the age of the limits in the top border and keyboard shortcuts below the table](docs/examples/picker.svg)

[Quick start](#quick-start) · [Switch CLI profiles](#switch-cli-profiles) · [Usage logins](#usage-logins) · [Read the overview](#read-the-overview) · [CLI tool versions](#cli-tool-versions)

## Quick start

Install with Node.js 24.2 or later and [pnpm](https://pnpm.io/installation) 10 or later on macOS.

```bash
git clone https://github.com/vachekcz/aiu.git
cd aiu
pnpm install --frozen-lockfile
pnpm add --global .
```

If pnpm reports that its global bin directory is not in `PATH`, run `pnpm setup` and the `source`
command it prints (or open a new terminal and `cd` back into the clone), then run
`pnpm add --global .` again.

Open `aiu` and press **A** to sign in to the services you use. For Grok, `aiu` automatically
includes a signed-in Grok CLI.

```bash
eval "$(aiu shell)"        # Enable switching in this zsh or bash terminal
aiu                        # Open the interactive overview
```

`aiu login claude` and `aiu login chatgpt` add an account without opening the overview.

To enable switching in future terminals too, run `pnpm run setup:shell` from the clone. It shows
the file and the line it would append, and changes nothing unless you answer **y**.

| Key | Action |
| --- | --- |
| ↑ / ↓ | Move between accounts, including expired logins. |
| Enter | Switch to the selected CLI profile. An expired usage login is [renewed first](#renew-an-expired-login) when needed. |
| R | Renew the selected usage login and update its limits without switching profiles. |
| A | [Add an account](#add-an-account). |
| Space | Load the limits again now. Ignored for two seconds after a load. |
| Q / Esc / Ctrl+C | Leave the picker without switching. |

The picker loads the limits again every minute. Its top border shows how old they are and when the
next load is due: `Updated 24s ago · refresh in 36s`. When a load fails for an account, that account
keeps its last limits and the border reads `Refresh failed · data 3m 12s old · retry in 48s`; an
expired login replaces the row, as it does at start. A load reads the usage endpoints and sends
nothing to a model. The Claude and Codex active marks, the end of the CLI login and the tool
versions are checked once, when `aiu` starts; adding an account checks all but the versions again.

Running `aiu` several times does not multiply the requests. Loaded limits are kept in
`~/.config/ai-usage/cache` and every run uses them for up to 55 seconds; Space asks for limits at
most 10 seconds old. When a service answers HTTP 429 for an account, no run asks about that account
again before `Retry-After` (at most an hour) or a pause that starts at a minute and doubles up to
15 minutes, whichever is longer. Until then `aiu` shows the last limits, up to an hour old, and says
they are old; an open picker keeps the rows it already shows. The Grok CLI row is loaded every
time.

**Just want the table?** Run `aiu -p` or `aiu --print`. For scripts, use `aiu --json`.
Plain `aiu` also prints once and exits when input or output is redirected. Run `aiu --help`
for the command reference.

**Upgrading an existing clone?** Quit any open `aiu` first: a running picker keeps using the old
code. Then run `git pull` on your main branch. The linked command runs directly from the clone. The
[post-merge hook](#development) updates dependencies when needed.
Run `eval "$(aiu shell)"` again in any open terminal that has an older shell function.

## Switch CLI profiles

`eval "$(aiu shell)"` defines a function in the current zsh or bash session. To
enable it for future terminals, run `pnpm run setup:shell` from the root of the
clone. It uses your `SHELL` to choose a file.

| Shell | Startup file |
| --- | --- |
| zsh | `~/.zshrc` or `$ZDOTDIR/.zshrc` when an absolute `ZDOTDIR` is exported |
| bash | `~/.bashrc`. For login shells, check that your login file sources it. |

With your consent, setup appends a small block starting with `# aiu account switching`.
It loads the function only when `aiu` is on PATH. Remove those two lines to disable it.
Setup skips a file that already has this block or a standalone `eval "$(aiu shell)"`
line; it does not recognise other ways of loading the function. If you manage your startup file through a symlink, add that line manually
after setting up your PATH. Without the function, a switch prints the command to apply
manually and returns a nonzero exit code.

```bash
aiu                        # Pick across all services (also aiu switch)
aiu switch claude          # Filter by CLI
aiu switch codex           # Also accepts chatgpt
aiu switch grok
aiu switch claude/work     # Select the account labelled work
aiu switch codex --auto    # Use the Codex recommendation without prompting
aiu switch --auto          # Try the recommendation for each service
```

The cursor `❯` starts on the first recommended account that is not already active.
If all recommendations are active, it starts on the first one. When no account can
be recommended, use an arrow key to select a row before pressing Enter.

**Start a new `claude`, `codex` or `grok` session in the same terminal after switching.**
The shell function sets or unsets `CLAUDE_CONFIG_DIR`, `CODEX_HOME` or `GROK_HOME`.
Running sessions, other terminals and desktop apps keep their profiles. Select the previous
account to switch back. Each profile may have its own settings, plugins and history.

The first switch may open the CLI's own login. Sign in with the e-mail associated with
the selected account. `aiu` verifies the CLI identity before applying a profile and stops
if several accounts for that service share an e-mail. Claude Code can reuse verified
profiles in `~/.claude-profiles/*` and `~/.claude-quotabar-*`.

A Claude login ends after some time, and the profile then stops being marked active. `aiu` signs in again only
in its own profiles, stored in `~/.config/ai-usage/profiles`. For any other, such as `~/.claude`, and for the
profile in use, selecting the account shows the `claude auth login` command to run. The profile then keeps its
settings and history.

`--auto` never opens a login. It skips services without a usable recommendation and
reports missing profiles. A successful switch for another service still takes effect.

## Usage logins

The login used to read limits is separate from the profile used to run Claude Code or Codex.
`aiu` never copies or refreshes their tokens.

```bash
aiu login claude --name work       # Save under a short label
aiu accounts                       # List stored usage logins
aiu remove claude/work             # Forget that usage login and keep the CLI profile
```

Without `--name`, `aiu login` labels a Claude or ChatGPT account with the e-mail it logged in with,
e.g. `claude/me@example.com`. Logging in again to an account `aiu` already knows, even one added under
another label, renews that account instead of adding it twice. Pass `--name` for a shorter label, or
when one e-mail has several subscriptions (e.g. a personal and a team plan) and each needs its own
label. `--name` uses exactly the label given, so to rename an account, log in with the new name and
remove the old entry (`aiu remove claude/me@example.com`). The grok.com cookie login does not report
the e-mail, so `aiu login grok` always needs `--name`.

Without `--name`, `aiu login` stops and keeps the stored login when it belongs to another e-mail or, for
ChatGPT, to a different subscription with the same e-mail. It also stops when several stored accounts of
that service use the e-mail. Claude logins are compared by e-mail only,
so a second Claude subscription with the same e-mail replaces the stored login unless you pass `--name`.
With `--name`, the new login replaces whatever is stored under that label.

To add several accounts of the same service, switch the account in the browser
(or use a private window) before each login.

### Add an account

Press **A** in the picker and choose the service with **1**, **2** or **3**; Esc goes back to the table.
With `aiu switch claude` there is only one service, so its login starts at once. The login is the same
as `aiu login` without `--name`. When it is done, the picker comes back with the cursor on the new
account. Ctrl+C during the login returns to the picker without adding anything. Once `Loading limits…`
appears, the login is saved, so Ctrl+C only skips the wait.

If you sign in to an account that is already added, `aiu` asks first: press Enter to renew its login,
or type a label to keep both. Accounts of one service that share an e-mail show their limits, but `aiu`
cannot switch to any of them or renew them with **R**. When ChatGPT reports a different subscription
for the same e-mail, `aiu` does not offer to renew the account and asks for a new label. For Grok, which
does not report the e-mail, it asks for the label before the cookie.

### Renew an expired login

Move to the expired row and press **R** to renew just that login, or **Enter** to
renew it and switch. A Claude account whose CLI profile is still signed in does not need it: **Enter**
switches at once, and the limits stay hidden until you press **R**. If the login of its CLI profile has ended
too, see [Switch CLI profiles](#switch-cli-profiles). For Claude and ChatGPT, `aiu` checks the e-mail and loads the
limits before saving the login under the existing label. For ChatGPT it also checks
the subscription ID when available.

A browser signed in to claude.ai offers only the account it uses. When you renew a Claude usage login with **R** or
**Enter**, `aiu` therefore does not open the browser but copies a sign-in link with the e-mail filled in
(`aiu login claude` still opens it). Close any private windows, because
they may share a session, and paste the link into a new one. If claude.ai e-mails you a link, open it in that
window too. When your browser already uses the right account, open the printed link directly instead. If **Enter**
then has to sign in to the CLI profile as well, `claude auth login` opens your usual browser.

After **R**, the cursor stays on the account even
if the refreshed limits change the order. Ctrl+C during authorization returns to the picker.
If the new login was already saved, the picker keeps its updated limits and cancels the switch.

When `aiu` cannot verify an account automatically, select the expired row and press
**Enter**. The picker closes and prints the full manual login command for that account.
You can also find the command in `aiu -p`. A full usage window or a network error does
not trigger reauthorization.

### Grok

A signed-in `grok` CLI (`grok login`) is included without `aiu login`. `aiu` reads its shared usage pool
from the billing endpoint the CLI uses, with the access token already in `~/.grok/auth.json` (or
`$GROK_HOME/auth.json`). It does not refresh the token or write the file back. The row is labelled with the
account e-mail. The Week bar in the first image is that whole pool. `Grok Build 16 % · Grok Bot 6 %` is
the same 22 % split by product, the CLI and chat on grok.com. When the token has expired, the row says
`Login expired`. Use the command shown after pressing Enter. For an inactive profile, keep the
`GROK_HOME='…'` prefix so `grok login` targets the selected profile.

Use `aiu login grok --name <label>` for a separate grok.com session. It stores the `cookie` header
and user agent of a logged-in grok.com tab (the command prints where to copy them). Paid plans show
their weekly usage pool, free accounts their query quota. When the cookie expires, the row shows
`Login expired`. Run the same command again and paste a fresh cookie. If Cloudflare refuses the request,
the row says `Unavailable (blocked)`. An `aiu login grok` with the same label as the CLI account is the
one that is shown.

Use the e-mail as the cookie label to match a Grok CLI profile. A cookie alone cannot
sign in to Grok CLI. With a custom `GROK_CLI_CHAT_PROXY_BASE_URL`, `aiu` reads only
the current Grok profile and disables Grok switching.

## Read the overview

The picker and [printed table](docs/examples/typical.svg) share the same framed sections.
On narrow terminals the bars take less space, and when the columns no longer fit,
each value appears next to its label. The picker follows the selected account as you resize.
If an account is taller than the screen, use ↓ More and ↑ Back to read its details
before moving to another account.

`Use now` shows one recommendation per service. `Switch to` points to the recommended account.
`Keep using` means that account is already active. When no account is usable, the row shows
which account frees up first and when, if known.

`aiu` prioritizes the earliest weekly reset
(unknown dates come last) so less allowance goes unused. It skips accounts whose
5h or weekly limit is used up and accounts that report neither limit. Accounts with less than 10 % of
their 5h window left come last, because they would stop again within minutes, and accounts without a
weekly limit come after those with one. For an account due earlier, `Use now` suggests switching
back when its 5h window reopens. It skips that suggestion if the wait leaves less than a minute
before the weekly reset.

`Accounts` groups accounts by service and orders them by reset time. Grok accounts
with a monthly allowance show `Month` in place of `Week`. In `aiu -p`,
login commands too long for the frame appear below it so you can copy the entire command.

| Symbol | Meaning |
| --- | --- |
| `❯` | Selected row in the picker |
| `✓` | Active CLI account in this terminal |
| `★` | Recommended account, which may also be active |
| `‖` | Waiting for the 5h window to reset |
| `✗` | Weekly or monthly allowance used up |
| `!` | Could not load usage. A login command appears when available. |

- **Usage bars** turn orange at 50 % and red at 80 %. A dash means the service has no
  limit for that column.
- **Resets in** shows the time left for the limit immediately to its left. The vertical line
  separates the short window and its countdown from the weekly or monthly allowance and
  its countdown. A dash in the short window's countdown means no reset time was reported.
  On narrow screens, the percentages and countdowns take priority over the bars.
- **Model columns** show individual limits. For a used-up model, `✗ used` means it resets
  with the weekly allowance. A countdown gives a separate reset time and `✗ unknown` means
  the time is unavailable. `Fable first` marks the first account with room for Fable. It skips
  blocked accounts with less than a minute to use the allowance after the block ends.
- **Burn** shows how much allowance remains for the period. The colour reflects the hourly pace
  needed to spend it before the reset, excluding time blocked by a full 5h window. The note shows
  that pace from 1.5 %/h. If the 5h window reopens at or after the reset, `will lapse unused`
  appears beside the remaining percentage. If only seconds remain, the note reads
  `<1m to use it`. Grok can also show the breakdown by product.
- **The end of a Claude login** appears in its last week, for example `CLI login ends within 3d 2h`. That is the
  latest expected date and the login can end a few days earlier, so renew it once the note appears. The CLI
  login belongs to Claude Code, which does not extend it when you use it. Its end is shown for the active account
  only; renew it with `claude auth login` and reopen `aiu`. The usage login is the one `aiu` reads the limits with; renew it with
  **R**. The note is missing when the date is not known.

Terminals that report `COLORTERM=truecolor` or `24bit` use the colours shown here.
For a light background, try `COLORTERM= aiu` to use your terminal's palette.
Set `NO_COLOR=1` or pipe the output to disable colours.

### What it shows in other situations

The images below are the real output for made-up accounts, rendered by `pnpm run docs:examples`.

**The account due first has a full 5h window.** It keeps its place in the order, marked `‖` with the
time its window frees up. `★` moves to the next account, and `Use now` says when to switch back.

![aiu output with the first Claude account waiting for its 5h window](docs/examples/session-full.svg)

**A weekly limit is used up.** The account moves below the burn order with `✗` and the time it frees up.
Its used-up limits stay red, the rest of the row is dimmed.

![aiu output with one Claude account whose weekly limit is used up](docs/examples/weekly-used-up.svg)

**Allowance is about to lapse.** The order stays by deadline, but `Burn` turns orange or red when the
pace needed before the reset gets high, and the note names that pace.

![aiu output with 65 % left 9 hours before the reset, shown in red as needing 7.2 %/h](docs/examples/lapse-risk.svg)

**Nothing is usable right now.** `Use now` says which account frees up first and when. Accounts waiting
for their 5h window stay in the order, the one with a used-up week goes below it.

![aiu output where every Claude account is waiting, and ChatGPT is usable](docs/examples/nothing-usable.svg)

**Errors and missing data.** Failed accounts appear below the others. An unknown
reset sorts after known dates. If every account for a service fails, `Use now` reports it.

![aiu output with an expired Claude login, an unknown reset and a blocked Grok account](docs/examples/errors.svg)

### JSON output

`aiu --json` includes `active` on each account. It is true when the current CLI login
matches that account. `cliLoginEndsAt` is the latest expected end of the active CLI login, and `loginEndsAt`
that of the usage login on accounts whose limits loaded, both when known. Each limit carries a `kind` (`session`, `weekly` or
`model`) when known, and a top-level `recommendation` object holds the advice (`providers`, `models` and
`plan`).

## CLI tool versions

The `Tools` section shows one row per installed CLI (`claude`, `codex` or `grok`).
A newer version appears in orange when available.

![aiu output ending with a Tools section: claude and codex have a newer version, grok is up to date](docs/examples/tools.svg)

The latest versions come from the npm registry (`claude`, `codex`) and from `grok update --check`. They
are looked up at most once a day, in parallel with the usage, and a lookup that fails or takes more than
3 seconds just leaves the newer version out. `aiu --json` lists the same under `tools`.

Run `aiu update` for all installed tools or `aiu update claude codex` for specific ones.
Each tool runs its own update command in turn. Here's a sample result.

```
  claude   2.1.330 → 2.1.341   ✓ updated
  codex    0.171.0             ! failed: npm exited with code 1
  grok     1.0.89              ✓ already latest
```

`chatgpt` is an alias for `codex`. Tools already up to date are skipped. If an update
leaves an older version installed, `aiu` reports a failure. It continues with the remaining
tools and exits with code 1 if any update failed.

## Storage

- Usage logins created by `aiu login` live in macOS Keychain under service `ai-usage`.
- `~/.config/ai-usage/accounts.json` stores account labels and identities.
- New CLI profiles live under `~/.config/ai-usage/profiles/<provider>/<label>`. Each CLI manages
  its own login. Grok CLI manages its own `auth.json`. `aiu remove` removes the usage login
  and leaves CLI profiles intact.
- New Codex profiles use the system keyring. Before starting a Codex login in an existing
  managed profile, `aiu` requires `cli_auth_credentials_store = "keyring"` as the first
  setting in a regular `config.toml` file. Keep that setting unique and above any tables.

The usage endpoints are unofficial and may change without notice.

## Development

```bash
pnpm test
pnpm run typecheck
pnpm run docs:links
pnpm run docs:examples    # Regenerate the README images after output changes
```

`pnpm run docs:links` checks relative links under `docs/`. It skips `docs/superpowers/`.
CI also runs `pnpm audit --prod`. The pre-push hook does not, because the audit calls the npm registry.

`pnpm install --frozen-lockfile` wires two Git hooks (`HOOK_SKIP=1` skips either):

- pre-push checks the doc links on every push, and runs the typecheck and tests when the push changes
  code. CI does the same on every PR.
- post-merge runs `pnpm install --frozen-lockfile` after a `git pull` that changes `pnpm-lock.yaml`,
  so the typecheck and tests use the current packages. `aiu` itself runs without any.
