import { chmod, mkdir, readdir, rename, unlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { withFileLock } from '../src/lock.ts';
import { tempDir } from './helpers/tempDir.ts';

vi.mock('node:fs/promises', { spy: true });

let dir: string;

beforeEach(async () => {
  dir = await tempDir({ config: true });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Leaves a lock behind as a run that was killed would. Returns its directory and the holder's file. */
async function abandonedLock(name: string): Promise<{ lockDir: string; holderFile: string }> {
  const lockDir = join(dir, 'locks', name);
  const holderFile = join(lockDir, '999999-dead');
  await mkdir(lockDir, { recursive: true });
  await writeFile(holderFile, '');
  return { lockDir, holderFile };
}

describe('withFileLock', () => {
  it('serialises holders of the same lock', async () => {
    const events: string[] = [];
    const holder = (name: string) =>
      withFileLock('claude__personal', async () => {
        events.push(`${name}:start`);
        await sleep(30);
        events.push(`${name}:end`);
      });

    await Promise.all([holder('a'), holder('b')]);

    expect(events).toHaveLength(4);
    expect(events[1]).toBe(`${events[0]!.split(':')[0]}:end`);
  });

  it('returns the callback result and releases the lock on error', async () => {
    await expect(withFileLock('x', async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(await withFileLock('x', async () => 42, { timeoutMs: 200 })).toBe(42);
  });

  it('takes over a stale lock file', async () => {
    const { lockDir, holderFile } = await abandonedLock('stale');
    // This process is alive, so only the age makes the lock stale.
    const ownFile = join(lockDir, `${process.pid}-old`);
    await rename(holderFile, ownFile);
    const old = new Date(Date.now() - 120_000);
    await utimes(ownFile, old, old);

    expect(await withFileLock('stale', async () => 'ok', { timeoutMs: 200, staleMs: 60_000 })).toBe('ok');
  });

  it('takes over a fresh lock whose holder process is gone', async () => {
    await abandonedLock('orphan');
    expect(await withFileLock('orphan', async () => 'ok', { timeoutMs: 200, staleMs: 60_000 })).toBe('ok');
  });

  it('lets only one of two waiters take over a stale lock', async () => {
    await abandonedLock('raced');
    let markTaken!: () => void;
    const taken = new Promise<void>((resolve) => (markTaken = resolve));
    // Both waiters find the lock stale. The first one removes it only after the second one has it.
    const { unlink: realUnlink } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(unlink).mockImplementationOnce(async (file) => {
      await taken;
      return realUnlink(file);
    });
    let holders = 0;
    let mostHolders = 0;
    const waiter = () => withFileLock('raced', async () => {
      holders += 1;
      mostHolders = Math.max(mostHolders, holders);
      markTaken();
      await sleep(200);
      holders -= 1;
    });

    await Promise.all([waiter(), waiter()]);

    expect(mostHolders).toBe(1);
  });

  it('times out while a fresh lock is held', async () => {
    let releaseHolder!: () => void;
    let markHeld!: () => void;
    const held = new Promise<void>((resolve) => (markHeld = resolve));
    const holder = withFileLock('busy', () => {
      markHeld();
      return new Promise<void>((resolve) => (releaseHolder = resolve));
    });
    try {
      await held;
      await expect(withFileLock('busy', async () => 'never', { timeoutMs: 100 })).rejects.toThrow(
        'Timed out waiting for lock',
      );
    } finally {
      releaseHolder();
      await holder;
    }
  });

  it('does not release a lock that another holder took over', async () => {
    const lockDir = join(dir, 'locks', 'taken');
    await withFileLock('taken', async () => {
      // Simulates a waiter that judged this lock stale and acquired it meanwhile.
      const [holder] = await readdir(lockDir);
      await rename(join(lockDir, holder!), join(lockDir, '1-someone-else'));
    });
    expect(await readdir(lockDir)).toEqual(['1-someone-else']);
  });

  it('fails instead of spinning when a stale lock cannot be removed', async () => {
    const { lockDir } = await abandonedLock('stuck');
    await chmod(lockDir, 0o500);
    try {
      await expect(withFileLock('stuck', async () => 'never', { timeoutMs: 200 })).rejects.toThrow(/EACCES/);
    } finally {
      await chmod(lockDir, 0o700);
    }
  });
});
