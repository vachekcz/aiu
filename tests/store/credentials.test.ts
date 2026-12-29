import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadCredentials } from '../../src/store/credentials.ts';
import * as keychain from '../../src/store/keychain.ts';

// Replaces the writes too: the default service holds the real logins.
vi.mock('../../src/store/keychain.ts', async (importOriginal) => ({
  ...await importOriginal<typeof keychain>(),
  readSecret: vi.fn(),
  writeSecret: vi.fn(),
  deleteSecret: vi.fn(),
}));

describe('loadCredentials', () => {
  afterEach(() => {
    vi.mocked(keychain.readSecret).mockReset();
  });

  it('names the account and the fix when the stored value is not valid JSON', async () => {
    vi.mocked(keychain.readSecret).mockResolvedValue('{"accessToken": "trunc');
    await expect(loadCredentials('claude/personal')).rejects.toThrow(
      'Stored login for claude/personal is corrupted; run: aiu login claude --name personal',
    );
  });

  it('names the same fix when the Keychain entry itself is damaged', async () => {
    vi.mocked(keychain.readSecret).mockRejectedValue(new keychain.DamagedSecretError('Incomplete keychain entry for claude/personal'));
    await expect(loadCredentials('claude/personal')).rejects.toThrow(
      'Stored login for claude/personal is corrupted; run: aiu login claude --name personal',
    );
  });

  it('does not suggest a new login when the Keychain cannot be read, e.g. while it is locked', async () => {
    vi.mocked(keychain.readSecret).mockRejectedValue(new Error('Keychain read failed (36)'));
    await expect(loadCredentials('claude/personal')).rejects.toThrow(/^Keychain read failed \(36\)$/);
  });
});
