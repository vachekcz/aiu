import { readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { configDir } from './store/configDir.ts';
import { writeJsonFile } from './store/jsonFile.ts';
import type { UsageSnapshot } from './types.ts';

/** What one run leaves for the others about an account. Usage numbers only, never credentials. */
export interface CacheEntry {
  /** The last limits the provider returned. */
  last?: { snapshot: UsageSnapshot; fetchedAt: Date };
  /** Set by HTTP 429: nobody asks again before `until`. */
  blocked?: { until: Date; strikes: number; message: string };
}

/** Best effort: none of these fail, a broken or unwritable cache only means asking the provider again. */
export interface UsageCache {
  read(id: string): Promise<CacheEntry>;
  write(id: string, entry: CacheEntry): Promise<void>;
  remove(id: string): Promise<void>;
}

const file = (id: string) => join(configDir(), 'cache', `${id.replaceAll('/', '__')}.json`);

const isDate = (value: unknown): value is Date => value instanceof Date && !Number.isNaN(value.getTime());

const reviveDates = (key: string, value: unknown) =>
  ['resetsAt', 'fetchedAt', 'until'].includes(key) && typeof value === 'string' ? new Date(value) : value;

export const fileUsageCache: UsageCache = {
  async read(id) {
    try {
      const { last, blocked } = JSON.parse(await readFile(file(id), 'utf8'), reviveDates) as CacheEntry;
      return {
        ...(last && isDate(last.fetchedAt) && Array.isArray(last.snapshot?.limits) ? { last } : {}),
        ...(blocked && isDate(blocked.until) ? { blocked } : {}),
      };
    } catch {
      return {};
    }
  },

  async write(id, entry) {
    await writeJsonFile(file(id), entry).catch(() => undefined);
  },

  async remove(id) {
    await unlink(file(id)).catch(() => undefined);
  },
};
