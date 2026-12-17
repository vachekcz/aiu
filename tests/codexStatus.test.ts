import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { codexEmail } from '../src/codexStatus.ts';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

function fakeServer() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    kill: vi.fn(),
    unref: vi.fn(),
  });
  const requests: unknown[] = [];
  child.stdin.on('data', (data) => requests.push(JSON.parse(data.toString())));
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ChildProcess);
  const reply = (message: object) => child.stdout.write(`${JSON.stringify(message)}\n`);
  return { child, requests, reply };
}

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe('codexEmail', () => {
  it('initializes the selected profile, ignores notifications and reads the e-mail without refreshing', async () => {
    const { child, requests, reply } = fakeServer();
    const env = { CODEX_HOME: '/example/profile' };
    const email = codexEmail(env);
    expect(spawn).toHaveBeenCalledWith('codex', ['app-server'], { env, stdio: ['pipe', 'pipe', 'ignore'] });
    expect(requests).toEqual([{ method: 'initialize', id: 0, params: { clientInfo: expect.objectContaining({ name: 'aiu' }) } }]);
    reply({ id: 0, result: {} });
    reply({ method: 'account/updated', params: {} });
    reply({ id: 1, method: 'unrelated/request', params: {} });
    expect(requests.slice(1)).toEqual([
      { method: 'initialized' },
      { method: 'account/read', id: 1, params: { refreshToken: false } },
    ]);
    child.stdout.write('{"id":1,"result":{"account":');
    child.stdout.write('{"type":"chatgpt","email":"me@example.com"}}}\n');
    expect(await email).toBe('me@example.com');
    expect(child.kill).toHaveBeenCalledOnce();
    expect(child.stdin.destroyed).toBe(true);
    expect(child.stdout.destroyed).toBe(true);
  });

  it.each([null, { type: 'apiKey', email: 'me@example.com' }, { type: 'chatgpt', email: 123 }])(
    'reports unknown for account %j',
    async (account) => {
      const { reply } = fakeServer();
      const email = codexEmail({});
      reply({ id: 0, result: {} });
      reply({ id: 1, result: { account } });
      expect(await email).toBeNull();
    },
  );

  it.each(['spawn', 'stdin', 'stdout', 'closed', 'malformed', 'rejected'])('handles a %s failure', async (failure) => {
    const { child, reply, requests } = fakeServer();
    const email = codexEmail({});
    if (failure === 'spawn') child.emit('error', new Error('ENOENT'));
    if (failure === 'stdin') child.stdin.emit('error', new Error('EPIPE'));
    if (failure === 'stdout') child.stdout.emit('error', new Error('EIO'));
    if (failure === 'closed') child.stdout.end();
    if (failure === 'malformed') child.stdout.write('invalid JSON\n');
    if (failure === 'rejected') reply({ id: 0, error: { code: -32600 } });
    expect(await email).toBeNull();
    expect(requests).toHaveLength(1);
    expect(child.kill).toHaveBeenCalledOnce();
  });

  it('stops an unresponsive server within the probe timeout', async () => {
    vi.useFakeTimers();
    const { child } = fakeServer();
    const email = codexEmail({});
    vi.advanceTimersByTime(3_000);
    expect(await email).toBeNull();
    expect(child.kill).toHaveBeenCalledOnce();
  });
});
