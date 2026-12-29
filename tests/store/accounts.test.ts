import { homedir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { withFileLock } from '../../src/lock.ts';
import { listAccounts, removeAccount, upsertAccount } from '../../src/store/accounts.ts';
import { configDir } from '../../src/store/configDir.ts';
import { tempDir } from '../helpers/tempDir.ts';

beforeEach(async () => {
  await tempDir({ config: true });
});

describe('accounts store', () => {
  it('returns an empty list when the file does not exist', async () => {
    expect(await listAccounts()).toEqual([]);
  });

  it('appends new accounts and replaces existing ones in place', async () => {
    await upsertAccount({ provider: 'claude', label: 'personal' });
    await upsertAccount({ provider: 'chatgpt', label: 'pro' });
    await upsertAccount({ provider: 'claude', label: 'personal', identity: 'me@example.com' });

    expect(await listAccounts()).toEqual([
      { provider: 'claude', label: 'personal', identity: 'me@example.com' },
      { provider: 'chatgpt', label: 'pro' },
    ]);
  });

  it('treats an empty AI_USAGE_CONFIG_DIR as unset', () => {
    vi.stubEnv('AI_USAGE_CONFIG_DIR', '');
    expect(configDir()).toBe(join(homedir(), '.config', 'ai-usage'));
  });

  it('removes an account and reports whether it existed', async () => {
    await upsertAccount({ provider: 'grok', label: 'main' });
    expect(await removeAccount('grok/main')).toBe(true);
    expect(await removeAccount('grok/main')).toBe(false);
    expect(await listAccounts()).toEqual([]);
  });

  it('keeps every account when several are added at the same time', async () => {
    const labels = ['a', 'b', 'c'];
    await Promise.all(labels.map((label) => upsertAccount({ provider: 'claude', label })));
    expect((await listAccounts()).map((account) => account.label).sort()).toEqual(labels);
  });

  it('neither loses an added account nor brings back a removed one when both happen at the same time', async () => {
    await upsertAccount({ provider: 'claude', label: 'old' });
    await Promise.all([removeAccount('claude/old'), upsertAccount({ provider: 'claude', label: 'new' })]);
    expect(await listAccounts()).toEqual([{ provider: 'claude', label: 'new' }]);
  });

  it('can change the list while the lock of an account is held', async () => {
    await withFileLock('claude__work', () => upsertAccount({ provider: 'claude', label: 'work' }), { timeoutMs: 200 });
    expect(await listAccounts()).toEqual([{ provider: 'claude', label: 'work' }]);
  });
});
