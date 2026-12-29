import { get } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';

/** Simulates a browser hitting a local URL; resolves with the status code. */
export function httpGet(url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = get(url, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    }).on('error', reject);
    request.setTimeout(2000, () => request.destroy(new Error(`No response from ${url}`)));
  });
}

/** A fixed port would clash when the tests run in several worktrees at once. */
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}

export const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
