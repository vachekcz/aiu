import { createServer } from 'node:http';

export interface CallbackOptions {
  port: number;
  path: string;
  expectedState: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

const page = (message: string) =>
  `<!doctype html><meta charset="utf-8"><title>aiu</title><p style="font-family:system-ui">${message}</p>`;

/**
 * One-shot local HTTP server receiving the OAuth redirect.
 * `ready` settles once the port is bound; `code` resolves with the authorization code.
 */
export function waitForOAuthCallback(options: CallbackOptions) {
  const ready = Promise.withResolvers<void>();
  const code = Promise.withResolvers<string>();
  // Either promise may reject before the caller starts awaiting it.
  ready.promise.catch(() => undefined);
  code.promise.catch(() => undefined);

  const server = createServer((request, response) => {
    let url: URL;
    try {
      url = new URL(request.url ?? '/', `http://localhost:${options.port}`);
    } catch {
      response.writeHead(400).end();
      return;
    }
    if (url.pathname !== options.path) {
      response.writeHead(404).end();
      return;
    }
    const finish = (status: number, message: string, outcome: () => void) => {
      response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' }).end(page(message));
      close();
      outcome();
    };
    const providerError = url.searchParams.get('error');
    if (providerError) {
      finish(400, 'Login was cancelled or refused. Return to the terminal.', () =>
        code.reject(new Error(providerError === 'access_denied' ? 'Login failed: access_denied' : 'Login failed')),
      );
      return;
    }
    const receivedCode = url.searchParams.get('code');
    if (url.searchParams.get('state') !== options.expectedState || !receivedCode) {
      finish(400, 'Login failed: state mismatch. Return to the terminal.', () =>
        code.reject(new Error('OAuth state mismatch')),
      );
      return;
    }
    finish(200, 'Login complete. You can close this tab and return to the terminal.', () => code.resolve(receivedCode));
  });

  let closed = false;
  const timer = setTimeout(() => fail(new Error('Timed out waiting for the browser login')), options.timeoutMs);
  const cancel = () => fail(new DOMException('Login cancelled', 'AbortError'));
  function close() {
    closed = true;
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', cancel);
    server.close();
  }
  function fail(error: Error) {
    if (closed) return;
    close();
    server.closeAllConnections();
    ready.reject(error);
    code.reject(error);
  }

  if (options.signal?.aborted) {
    cancel();
  } else {
    options.signal?.addEventListener('abort', cancel, { once: true });
    server.once('error', (error: NodeJS.ErrnoException) => {
      fail(
        error.code === 'EADDRINUSE'
          ? new Error(`Port ${options.port} is busy — is \`codex login\` running?`)
          : error,
      );
    });
    try {
      server.listen(options.port, '127.0.0.1', () => ready.resolve());
    } catch {
      fail(new Error('Could not start the browser login callback'));
    }
  }

  return { ready: ready.promise, code: code.promise, cancel };
}
