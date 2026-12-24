# Picker auto-refresh: design

Date: 2026-12-23. Size: a small change. Approved by Pavel in the conversation, including the coloured
before/after mock-up. Issue: #28.

## Intent

Pavel leaves the picker open while he works. Today it loads the limits once at start and then only
repaints that snapshot: the countdowns stand still and nothing says how old the numbers are. He wants the
picker to keep itself current and to say how fresh it is.

## Goals

- The picker loads the limits again every 60 s, and at once on **Space**. Space is ignored for 2 s
  after a load: a held key repeats many times a second and would flood the unofficial endpoints.
- The top border of the first panel shows how old the data is and when the next load comes.
- A load that fails for an account keeps that account's last good data.

Non-goals: the one-shot outputs (`aiu -p`, `aiu --json`, `aiu switch <id>`, `--auto`); a configurable
interval; checking the tool versions again (they are cached for 24 h anyway).

Anti-goals: a refresh must never move the cursor to another account, delay leaving the picker, or cut a
token refresh short. A transient error must not wipe good data or reshuffle the recommendation.

## Approaches

1. **The picker owns a timer and asks a `load` callback for new data.** Picked: one screen loop, and the
   merge of old and new rows stays outside the picker, next to the code that loads them.
2. **`pickAndSwitch` closes and reopens the picker every minute.** Reuses the resume path of
   reauthorization, but the alternate screen flickers and the scroll position is lost.
3. **A separate `aiu watch` command.** Leaves the picker itself stale, which is what was asked about.

For the status, Pavel picked the top border of `Use now` (like the legends of `Accounts` and `Tools`)
over a line of its own above the frame, which would cost the accounts a row in a small window.

## Output

```
╭─ Use now ──────────────────────────────────── Updated 24s ago · refresh in 36s ─╮
╭─ Use now ───────────────────────────────────────────────────────── Refreshing… ─╮
╭─ Use now ───────────────────── Refresh failed · data 3m 12s old · retry in 48s ─╮
╭─ Use now ───────────── 24s old · next 36s ─╮
  ↑↓ Move  Enter Switch  R Reauthorize  Space Refresh  Q Quit  Esc Cancel
```

- Normal: dim. Refreshing: cyan. Failed: `Refresh failed` in yellow, the rest dim.
- Each state has a short form (`24s old · next 36s`, `failed · 3m 12s old`). The border takes the longest
  form that fits and none when even the short one does not. The status never widens the frame.
- Durations: `24s`, `3m 12s`, `1h 5m`.
- The age is that of the oldest row on screen. The countdown ticks every second; a tick repaints only the
  lines that changed, so the rest of the screen stays still.
- `Space Refresh` joins the footer when it fits the line; the key works either way.
- After a failed load the line above the footer names the account and the reason once, like other
  notices: `Could not refresh claude/work: Timed out`.

## Behaviour

- A row is replaced by the new result, except when the new result is an error that does not ask for a
  login and the old row had limits: then the old row stays, with its older fetch time. An expired login
  replaces the row, as it does on a fresh start.
- The next load is due one interval after the last attempt, successful or not. Reopening the picker
  after a reauthorization keeps that schedule and loads at once when it is overdue.
- After new data the cursor stays on the same account id. If that account is gone it falls back as it
  does on start.
- Leaving the picker aborts the running usage requests and ignores their result. A token refresh in
  flight is not aborted: it finishes and writes the rotated token to Keychain before the process ends.
- The refresh uses the same provider filter as the picker (`aiu switch codex`) and asks only for the
  limits. The tool versions and the Claude and Codex active marks come from running those CLIs, which is
  too slow and too heavy to repeat every minute, so they stay as loaded at start.

## Left to the builder

Names, the module that holds the merge, and the tests. The texts above are fixed.
