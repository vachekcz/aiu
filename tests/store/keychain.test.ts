import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { DamagedSecretError, deleteSecret, readSecret, writeSecret } from '../../src/store/keychain.ts';

const SERVICE = 'ai-usage-test';
// The Keychain is shared by the whole computer, so every run needs its own names.
const RUN = randomBytes(4).toString('hex');
const ACCOUNT = `test/probe-${RUN}`;
const EMAIL_ACCOUNT = `test/me+${RUN}@example.com`;
/** One test and its cleanup start `security` up to 17 times, which takes seconds on a busy machine. */
const TIMEOUT_MS = 60_000;

const itemExists = (item: string): boolean => {
  try {
    execFileSync('security', ['find-generic-password', '-s', SERVICE, '-a', item], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};

describe('keychain store (real macOS Keychain)', { timeout: TIMEOUT_MS }, () => {
  beforeAll(() => {
    process.env.AI_USAGE_KEYCHAIN_SERVICE = SERVICE;
  });

  afterEach(async () => {
    await deleteSecret(ACCOUNT);
    await deleteSecret(EMAIL_ACCOUNT);
  }, TIMEOUT_MS);

  it('round-trips a short JSON value', async () => {
    const value = JSON.stringify({ accessToken: 'abc', refreshToken: 'def', expiresAt: 1 });
    await writeSecret(ACCOUNT, value);
    expect(await readSecret(ACCOUNT)).toBe(value);
  });

  it('round-trips a value longer than the security -i line limit', async () => {
    const value = randomBytes(6000).toString('base64');
    expect(value.length).toBe(8000);
    await writeSecret(ACCOUNT, value);
    expect(await readSecret(ACCOUNT)).toBe(value);
  });

  it('removes stale chunks when a long value is replaced by a short one', async () => {
    await writeSecret(ACCOUNT, randomBytes(6000).toString('base64'));
    expect(itemExists(`${ACCOUNT}#2`)).toBe(true);
    await writeSecret(ACCOUNT, 'short-1234');
    expect(await readSecret(ACCOUNT)).toBe('short-1234');
    expect(itemExists(`${ACCOUNT}#1`)).toBe(false);
    expect(itemExists(`${ACCOUNT}#2`)).toBe(false);
  });

  it('round-trips an account named by e-mail address', async () => {
    await writeSecret(EMAIL_ACCOUNT, 'value');
    expect(await readSecret(EMAIL_ACCOUNT)).toBe('value');
  });

  it('rejects a head that claims an absurd number of chunks', async () => {
    execFileSync('security', ['add-generic-password', '-U', '-s', SERVICE, '-a', ACCOUNT, '-w', 'chunks:999999999']);
    await expect(readSecret(ACCOUNT)).rejects.toThrow('Corrupted keychain entry');
    await expect(readSecret(ACCOUNT)).rejects.toBeInstanceOf(DamagedSecretError);
  });

  it('reports a missing chunk as a damaged entry', async () => {
    execFileSync('security', ['add-generic-password', '-U', '-s', SERVICE, '-a', ACCOUNT, '-w', 'chunks:2']);
    await expect(readSecret(ACCOUNT)).rejects.toThrow('Incomplete keychain entry');
    await expect(readSecret(ACCOUNT)).rejects.toBeInstanceOf(DamagedSecretError);
  });

  it('returns null for a missing account', async () => {
    expect(await readSecret('test/does-not-exist')).toBeNull();
  });

  it('deletes all items of an account', async () => {
    await writeSecret(ACCOUNT, randomBytes(6000).toString('base64'));
    await deleteSecret(ACCOUNT);
    expect(await readSecret(ACCOUNT)).toBeNull();
    [0, 1, 2, 3].forEach((index) => expect(itemExists(`${ACCOUNT}#${index}`)).toBe(false));
  });

  it('rejects account names that would need shell quoting', async () => {
    await expect(writeSecret('bad "name"', 'x')).rejects.toThrow('Invalid keychain account name');
  });
});
