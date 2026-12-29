import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { chatgptProvider } from '../../src/providers/chatgpt.ts';
import { claudeProvider } from '../../src/providers/claude.ts';
import { grokProvider } from '../../src/providers/grok.ts';
import { collectGrokCliUsage } from '../../src/providers/grokCli.ts';
import { stubFetch } from '../helpers/fetch.ts';
import { jsonResponse } from '../helpers/http.ts';
import { tempDir } from '../helpers/tempDir.ts';

const fetchMock = stubFetch();
const { signal } = new AbortController();
const claude = { accessToken: 'at', refreshToken: 'rt', expiresAt: 0 };
const chatgpt = { ...claude, accountId: 'acc-1' };
const grok = { cookie: 'sso=1', userAgent: 'test' };

const htmlPage = (status: number) =>
  new Response('<!DOCTYPE html><title>Page</title>', { status, headers: { 'content-type': 'text/html; charset=UTF-8' } });

/** What the caller learns: the kind of the error decides the row, the message is what the user reads. */
async function failure(request: () => Promise<unknown>, response: Response): Promise<string> {
  fetchMock.mockResolvedValue(response);
  return request().then(() => 'no error', (error: Error) => `${error.name}: ${error.message}`);
}

describe('a failed request', () => {
  const requests = {
    'Claude refresh': () => claudeProvider.refresh(claude, signal),
    'Claude usage': () => claudeProvider.fetchUsage(claude, signal),
    'ChatGPT refresh': () => chatgptProvider.refresh(chatgpt, signal),
    'ChatGPT usage': () => chatgptProvider.fetchUsage(chatgpt, signal),
    'Grok usage': () => grokProvider.fetchUsage(grok, signal),
  };

  it.each<[keyof typeof requests, number, string]>([
    ['Claude refresh', 400, 'AuthExpiredError: Claude token request rejected (HTTP 400)'],
    ['Claude refresh', 401, 'AuthExpiredError: Claude token request rejected (HTTP 401)'],
    ['Claude refresh', 403, 'Error: Claude token request HTTP 403'],
    ['Claude refresh', 429, 'RateLimitedError: Claude token request HTTP 429'],
    ['Claude usage', 400, 'Error: Claude usage HTTP 400'],
    ['Claude usage', 401, 'AuthExpiredError: Claude rejected the access token'],
    ['Claude usage', 403, 'Error: Claude usage HTTP 403'],
    ['Claude usage', 429, 'RateLimitedError: Claude usage HTTP 429'],
    ['ChatGPT refresh', 400, 'AuthExpiredError: ChatGPT token request rejected (HTTP 400)'],
    ['ChatGPT refresh', 401, 'AuthExpiredError: ChatGPT token request rejected (HTTP 401)'],
    ['ChatGPT refresh', 403, 'Error: ChatGPT token request HTTP 403'],
    ['ChatGPT refresh', 429, 'RateLimitedError: ChatGPT token request HTTP 429'],
    ['ChatGPT usage', 400, 'Error: ChatGPT usage HTTP 400'],
    ['ChatGPT usage', 401, 'AuthExpiredError: ChatGPT rejected the access token'],
    ['ChatGPT usage', 403, 'Error: ChatGPT usage HTTP 403'],
    ['ChatGPT usage', 429, 'RateLimitedError: ChatGPT usage HTTP 429'],
    ['Grok usage', 400, 'Error: Grok subscriptions HTTP 400'],
    ['Grok usage', 401, 'AuthExpiredError: Grok rejected the cookie'],
    ['Grok usage', 403, 'AuthExpiredError: Grok rejected the cookie'],
    ['Grok usage', 429, 'RateLimitedError: Grok subscriptions HTTP 429'],
  ])('%s, HTTP %i with JSON: %3$s', async (name, status, expected) => {
    expect(await failure(requests[name], jsonResponse({}, status))).toBe(expected);
  });

  it.each<[keyof typeof requests, number, string]>([
    ['Claude usage', 403, 'Error: Claude usage HTTP 403'],
    ['Claude usage', 429, 'RateLimitedError: Claude usage HTTP 429'],
    ['ChatGPT usage', 403, 'Error: ChatGPT usage HTTP 403'],
    ['Grok usage', 403, 'BlockedError: Grok subscriptions blocked by Cloudflare (HTTP 403)'],
    ['Grok usage', 429, 'RateLimitedError: Grok subscriptions HTTP 429'],
    ['Grok usage', 502, 'Error: Grok subscriptions HTTP 502'],
  ])('%s, HTTP %i with an HTML page: %3$s', async (name, status, expected) => {
    expect(await failure(requests[name], htmlPage(status))).toBe(expected);
  });
});

describe('a failed Grok CLI request', () => {
  let home: string;

  beforeEach(async () => {
    home = await tempDir();
    await writeFile(join(home, 'auth.json'), JSON.stringify({ 'https://auth.x.ai::client': { key: 'token' } }));
  });

  const row = async (response: Response) => {
    fetchMock.mockResolvedValue(response);
    const usage = await collectGrokCliUsage({ home, fetch, timeoutMs: 1000 });
    return usage?.status === 'error' ? usage.message : usage;
  };

  it.each([
    [400, 'Grok usage HTTP 400'],
    [401, 'Login expired'],
    [403, 'Login expired'],
    [429, 'Grok usage HTTP 429'],
    [502, 'Grok usage HTTP 502'],
  ])('HTTP %i with JSON: %s', async (status, expected) => {
    expect(await row(jsonResponse({}, status))).toBe(expected);
  });

  it.each([
    [403, 'Unavailable (blocked)'],
    [429, 'Grok usage HTTP 429'],
    [502, 'Grok usage HTTP 502'],
  ])('HTTP %i with an HTML page: %s', async (status, expected) => {
    expect(await row(htmlPage(status))).toBe(expected);
  });
});
