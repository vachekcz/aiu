# Add an account from the picker: design

Date: 2026-12-29. Size: a small change. Approved by Pavel in the conversation, including the footer
mock-ups. Issue: #39.

## Intent

An account can only be added with `aiu login <service>`. Pavel wants to do it from the running program,
without leaving the picker and remembering the command.

## Goals

- **A** in the picker adds an account and comes back with the cursor on it.
- `aiu` without any account opens the picker too, so the first account can be added there.
- Adding never overwrites a stored login without asking.

Non-goals: changing what `aiu login` does; signing in to the CLI profile in the same step (#36); removing
an account from the picker.

Anti-goals: the footer must not grow to two lines on an 80-column terminal for a healthy account. A
cancelled or failed login leaves everything as it was.

## Approaches

1. **`A` turns the footer into a choice of service.** Picked: the table stays on screen, Esc goes back
   and the login reuses the way `R` leaves the picker and returns.
2. **An `+ Add account` row in the table.** More visible, but it takes room in a small window and mixes
   an action into the list of accounts that the cursor and the recommendation work with.
3. **`A` closes the picker and asks in the terminal.** The least code, but a slip flips the screen for
   nothing.

## Output

```
  ↑↓ Move  Enter Switch  R Reauthorize  A Add  Space Refresh  Q Quit
  Add account:  1 Claude  2 ChatGPT  3 Grok  Esc Back
```

- `Esc Cancel` leaves the footer to make room. Esc still quits the picker.
- Without accounts the overview panels are left out and the line above the footer reads
  `No accounts yet. Press A to add one.`
- After the login that line reads `✓ Added claude/work.` or `✓ Renewed the login of claude/work.`

## Behaviour

- Esc in the choice goes back to the table, Q quits, a digit picks the service, other keys do nothing.
  The limits keep refreshing meanwhile. On a Czech keyboard the unshifted digit keys work too.
- `aiu switch claude` offers one service, so `A` starts its login at once.
- The login is the one of `aiu login` without `--name`: the label is the e-mail.
- When the e-mail is already added, the login says so and asks: Enter renews that account, a label adds
  the login as another account. Several accounts with that e-mail: no default, one of their labels renews.
- A label of an account with another e-mail is refused, and so is renewing an account with a different
  subscription (ChatGPT reports it). The question is asked again.
- Grok reports no e-mail, so the label is asked for first, then the cookie as today.
- Ctrl+C or an error returns to the picker, on the row it was on, with one line saying why.
- After saving, the limits load again and the active marks are checked, because the new account may be the
  one the CLI already uses.
- Output that is piped, `-p`, `--json`, `switch --auto` and direct switches stay as they are.

## Left to the builder

Names, the texts of the login questions and the tests.
