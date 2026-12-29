import { getEventListeners } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { waitForOAuthCallback } from '../../src/oauth/callbackServer.ts';
import { httpGet } from '../helpers/http.ts';

/** A fixed port would clash when the tests run in several worktrees at once. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}

const PORT = await freePort();

const options = { port: PORT, path: '/auth/callback', expectedState: 'st', timeoutMs: 5000 };

describe('waitForOAuthCallback', () => {
  it('resolves the code from a callback with the expected state', async () => {
    const { signal } = new AbortController();
    const callback = waitForOAuthCallback({ ...options, signal });
    await callback.ready;
    expect(await httpGet(`http://localhost:${PORT}/favicon.ico`)).toBe(404);
    expect(await httpGet(`http://localhost:${PORT}/auth/callback?code=c&state=st`)).toBe(200);
    expect(await callback.code).toBe('c');
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
  });

  it.each(['before', 'during', 'after'])('can cancel %s binding the port and immediately retry', async (when) => {
    const controller = new AbortController();
    if (when === 'before') controller.abort();
    const callback = waitForOAuthCallback({ ...options, signal: controller.signal });
    if (when === 'after') await callback.ready;
    controller.abort();
    if (when !== 'after') await expect(callback.ready).rejects.toMatchObject({ name: 'AbortError' });
    await expect(callback.code).rejects.toMatchObject({ name: 'AbortError' });
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);

    const retry = waitForOAuthCallback(options);
    await retry.ready;
    retry.cancel();
    await expect(retry.code).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('rejects a callback with a different state', async () => {
    const callback = waitForOAuthCallback(options);
    await callback.ready;
    expect(await httpGet(`http://localhost:${PORT}/auth/callback?code=c&state=other`)).toBe(400);
    await expect(callback.code).rejects.toThrow('OAuth state mismatch');
  });

  it('answers 400 to an unparseable request target and keeps waiting', async () => {
    const callback = waitForOAuthCallback(options);
    await callback.ready;
    expect(await httpGet(`http://localhost:${PORT}//`)).toBe(400);
    expect(await httpGet(`http://localhost:${PORT}/auth/callback?code=c&state=st`)).toBe(200);
    expect(await callback.code).toBe('c');
  });

  it('reports a cancelled consent instead of a state mismatch', async () => {
    const callback = waitForOAuthCallback(options);
    await callback.ready;
    expect(await httpGet(`http://localhost:${PORT}/auth/callback?error=access_denied&state=st`)).toBe(400);
    await expect(callback.code).rejects.toThrow('Login failed: access_denied');
  });

  it('does not echo arbitrary callback input in a login failure', async () => {
    const callback = waitForOAuthCallback(options);
    await callback.ready;
    expect(await httpGet(`http://localhost:${PORT}/auth/callback?error=secret&state=st`)).toBe(400);
    await expect(callback.code).rejects.toThrow(/^Login failed$/);
  });

  it('reports a busy port', async () => {
    const first = waitForOAuthCallback(options);
    await first.ready;
    const second = waitForOAuthCallback(options);
    await expect(second.ready).rejects.toThrow(`Port ${PORT} is busy`);
    await httpGet(`http://localhost:${PORT}/auth/callback?code=c&state=st`);
    await first.code;
  });

  it('cleans up a synchronous bind failure', async () => {
    const { signal } = new AbortController();
    const callback = waitForOAuthCallback({ ...options, port: -1, signal });
    await expect(callback.ready).rejects.toThrow('Could not start');
    await expect(callback.code).rejects.toThrow('Could not start');
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
  });

  it('times out when no callback arrives', async () => {
    const { signal } = new AbortController();
    const callback = waitForOAuthCallback({ ...options, timeoutMs: 50, signal });
    await callback.ready;
    await expect(callback.code).rejects.toThrow('Timed out waiting for the browser login');
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
  });
});
