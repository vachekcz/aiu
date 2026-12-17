import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { asRecord, asString } from './providers/parsing.ts';

/** Ask the CLI for its current identity over stdio. No token access or refresh is needed. */
export function codexEmail(env: NodeJS.ProcessEnv): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    const child = spawn('codex', ['app-server'], { env, stdio: ['pipe', 'pipe', 'ignore'] });
    const lines = createInterface({ input: child.stdout });
    const send = (request: object) => child.stdin.write(`${JSON.stringify(request)}\n`);
    const timer = setTimeout(() => finish(null), 3_000);
    let done = false;
    let initialized = false;
    function finish(email: string | null) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      lines.close();
      child.stdin.destroy();
      child.stdout.destroy();
      child.kill();
      child.unref();
      resolve(email);
    }

    child.on('error', () => finish(null));
    child.stdin.on('error', () => finish(null));
    lines.on('error', () => finish(null));
    lines.on('close', () => finish(null));
    lines.on('line', (line) => {
      if (done) return;
      try {
        const reply = asRecord(JSON.parse(line));
        // Server notifications and unrelated replies may arrive between the two responses.
        if (reply?.id !== (initialized ? 1 : 0) || reply.method) return;
        const result = asRecord(reply.result);
        if (reply.error || !result) return finish(null);
        if (!initialized) {
          initialized = true;
          send({ method: 'initialized' });
          send({ method: 'account/read', id: 1, params: { refreshToken: false } });
          return;
        }
        const account = asRecord(result.account);
        finish(account?.type === 'chatgpt' ? asString(account.email) || null : null);
      } catch {
        finish(null);
      }
    });
    send({ method: 'initialize', id: 0, params: { clientInfo: { name: 'aiu', title: 'aiu', version: '0.1.0' } } });
  }).catch(() => null);
}
