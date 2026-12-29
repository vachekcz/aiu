import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished, vi } from 'vitest';

/**
 * A new directory for the running test, removed when that test finishes. Call it in `beforeEach` or in
 * the test itself. With `config`, aiu keeps its own files there too, until the end of the test.
 */
export async function tempDir(options: { config?: boolean } = {}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'aiu-test-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  if (options.config) {
    vi.stubEnv('AI_USAGE_CONFIG_DIR', dir);
    onTestFinished(() => void vi.unstubAllEnvs());
  }
  return dir;
}
