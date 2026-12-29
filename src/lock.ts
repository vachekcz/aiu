import { randomBytes } from 'node:crypto';
import { mkdir, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { configDir } from './store/configDir.ts';

const RETRY_INTERVAL_MS = 50;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const hasCode = (error: unknown, ...codes: string[]): boolean =>
  codes.includes((error as NodeJS.ErrnoException).code ?? '');

async function unlinkIfPresent(file: string): Promise<void> {
  await unlink(file).catch((error: unknown) => {
    if (!hasCode(error, 'ENOENT')) throw error;
  });
}

/** The name of the holder's file, or undefined for a free lock. */
async function readHolder(lockDir: string): Promise<string | undefined> {
  try {
    return (await readdir(lockDir))[0];
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  }
}

function isProcessGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/** A lock is stale when it is old or its holder is gone (e.g. a run killed by Ctrl-C, which skips `finally`). */
async function isStale(lockDir: string, holder: string, staleMs: number): Promise<boolean> {
  try {
    const { mtimeMs } = await stat(join(lockDir, holder));
    if (Date.now() - mtimeMs > staleMs) return true;
    const pid = Number(holder.split('-')[0]);
    return Number.isInteger(pid) && pid > 0 && isProcessGone(pid);
  } catch {
    return false;
  }
}

/** Puts the holder's file in place in one step: a rename replaces an empty directory, never one with a file in it. */
async function moveIn(lockDir: string, holder: string): Promise<boolean> {
  const prepared = `${lockDir}.${holder}`;
  try {
    await mkdir(prepared, { mode: 0o700 });
    await writeFile(join(prepared, holder), '', { mode: 0o600 });
    await rename(prepared, lockDir);
    return true;
  } catch (error) {
    await rm(prepared, { recursive: true, force: true });
    if (hasCode(error, 'ENOTEMPTY', 'EEXIST')) return false;
    throw error;
  }
}

async function tryAcquire(lockDir: string, holder: string, staleMs: number): Promise<boolean> {
  const current = await readHolder(lockDir);
  if (current !== undefined) {
    if (!(await isStale(lockDir, current, staleMs))) return false;
    // Removes only the holder judged stale. Whoever took the lock over meanwhile has another file name.
    await unlinkIfPresent(join(lockDir, current));
  }
  return moveIn(lockDir, holder);
}

/**
 * Cross-process mutex based on a directory `<configDir>/locks/<name>`.
 * Guards token refreshes: refresh tokens rotate, so two concurrent refreshes would log one run out.
 * Also guards rewriting the accounts list, where the later of two writes would drop the other's change.
 * The directory of a held lock has one file, named "<pid>-<random token>" after the holder; without it
 * the lock is free. Everybody removes a holder by that name, so neither a release nor a takeover can
 * delete the lock of whoever took over meanwhile. A holder older than `staleMs` can still lose its lock
 * while it runs.
 */
export async function withFileLock<T>(
  name: string,
  fn: () => Promise<T>,
  options: { timeoutMs?: number; staleMs?: number } = {},
): Promise<T> {
  const { timeoutMs = 15_000, staleMs = 60_000 } = options;
  const locksDir = join(configDir(), 'locks');
  const lockDir = join(locksDir, name);
  const holder = `${process.pid}-${randomBytes(8).toString('hex')}`;
  await mkdir(locksDir, { recursive: true, mode: 0o700 });

  const deadline = Date.now() + timeoutMs;
  while (!(await tryAcquire(lockDir, holder, staleMs))) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for lock ${name}`);
    await sleep(RETRY_INTERVAL_MS);
  }

  try {
    return await fn();
  } finally {
    // Releasing is best effort: a leftover lock goes stale once this process exits.
    await unlinkIfPresent(join(lockDir, holder)).catch(() => undefined);
  }
}
