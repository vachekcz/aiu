import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withFileLock } from '../lock.ts';
import { accountId, type Account } from '../types.ts';
import { configDir } from './configDir.ts';
import { writeJsonFile } from './jsonFile.ts';

const accountsFile = (): string => join(configDir(), 'accounts.json');

export async function listAccounts(): Promise<Account[]> {
  try {
    return JSON.parse(await readFile(accountsFile(), 'utf8')) as Account[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

const saveAccounts = (accounts: Account[]): Promise<void> => writeJsonFile(accountsFile(), accounts);

/**
 * Reads and rewrites the list as one step, so two runs cannot overwrite each other's change. Safe
 * under an account's lock: nothing that runs in here takes another one.
 */
const updating = <T>(update: () => Promise<T>): Promise<T> => withFileLock('accounts', update);

export const upsertAccount = (account: Account): Promise<void> => updating(async () => {
  const accounts = await listAccounts();
  const id = accountId(account);
  const exists = accounts.some((existing) => accountId(existing) === id);
  const updated = exists
    ? accounts.map((existing) => (accountId(existing) === id ? account : existing))
    : [...accounts, account];
  await saveAccounts(updated);
});

export const removeAccount = (id: string): Promise<boolean> => updating(async () => {
  const accounts = await listAccounts();
  const remaining = accounts.filter((account) => accountId(account) !== id);
  if (remaining.length === accounts.length) return false;
  await saveAccounts(remaining);
  return true;
});
