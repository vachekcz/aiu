import { existsSync } from 'node:fs';
import { stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tempDir } from './tempDir.ts';

describe('tempDir', () => {
  const before = process.env.AI_USAGE_CONFIG_DIR;
  let dir: string;
  let previous: string | undefined;

  beforeEach(async () => {
    dir = await tempDir({ config: true });
  });

  afterEach(() => {
    previous = dir;
  });

  it('creates a directory and points the aiu config at it', async () => {
    expect((await stat(dir)).isDirectory()).toBe(true);
    expect(process.env.AI_USAGE_CONFIG_DIR).toBe(dir);
    await writeFile(join(dir, 'left-behind'), '');
  });

  it('starts every test with another directory and removes the last one with its files', () => {
    expect(previous).toBeDefined();
    expect(dir).not.toBe(previous);
    expect(existsSync(previous!)).toBe(false);
  });

  it('leaves the config alone unless asked', async () => {
    vi.unstubAllEnvs();
    expect(process.env.AI_USAGE_CONFIG_DIR).toBe(before);
    const other = await tempDir();
    expect(other).not.toBe(dir);
    expect(process.env.AI_USAGE_CONFIG_DIR).toBe(before);
  });
});

describe('after a test that used tempDir', () => {
  const before = process.env.AI_USAGE_CONFIG_DIR;

  it('sets the config directory for one test', async () => {
    expect(process.env.AI_USAGE_CONFIG_DIR).not.toBe(await tempDir({ config: true }));
  });

  it('has the environment back', () => {
    expect(process.env.AI_USAGE_CONFIG_DIR).toBe(before);
  });
});
