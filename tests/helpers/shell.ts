/**
 * Limits for tests that run a real shell. They only have to stop one that hangs: macOS delays the first run
 * of a new script, and a busy machine makes that worse.
 */
export const SHELL_COMMAND_TIMEOUT_MS = 15_000;
/** Longer than one command, so a hanging command is reported and not just the test around it. */
export const SHELL_TEST_TIMEOUT_MS = 60_000;
