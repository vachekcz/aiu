/**
 * Limits for tests that run a real shell. They only have to stop one that hangs: macOS checks a script the
 * first time it runs, and on a busy machine that alone can take seconds.
 */
export const SHELL_COMMAND_TIMEOUT_MS = 15_000;
/** Longer than one command, so a hanging command is reported and not just the test around it. */
export const SHELL_TEST_TIMEOUT_MS = 60_000;
