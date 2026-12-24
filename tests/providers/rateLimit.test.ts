import { describe, expect, it } from 'vitest';
import { httpError } from '../../src/providers/parsing.ts';
import { RateLimitedError } from '../../src/types.ts';
import { claudeProvider as claude } from '../../src/providers/claude.ts';
import { chatgptProvider as chatgpt } from '../../src/providers/chatgpt.ts';
import { grokProvider as grok } from '../../src/providers/grok.ts';
import { stubFetch } from '../helpers/fetch.ts';

const fetchMock = stubFetch({ now: new Date('2026-12-24T10:00:00Z') });
const limited = (retryAfter?: string) =>
  new Response('', { status: 429, headers: retryAfter ? { 'Retry-After': retryAfter } : {} });

describe('HTTP 429', () => {
  it.each([
    ['120', 120_000],
    ['Thu, 24 Dec 2026 10:05:00 GMT', 300_000],
    ['soon', undefined],
    [undefined, undefined],
  ])('reads Retry-After %s', (header, expected) => {
    const error = httpError('Usage HTTP 429', limited(header));
    expect(error).toBeInstanceOf(RateLimitedError);
    expect((error as RateLimitedError).retryAfterMs).toBe(expected);
  });

  it('leaves other statuses as plain errors', () => {
    expect(httpError('Usage HTTP 500', new Response('', { status: 500 }))).not.toBeInstanceOf(RateLimitedError);
  });

  it.each([
    ['Claude', () => claude.fetchUsage({ accessToken: 'a' } as never, AbortSignal.timeout(1000))],
    ['ChatGPT', () => chatgpt.fetchUsage({ accessToken: 'a', accountId: 'b' } as never, AbortSignal.timeout(1000))],
  ])('is reported as a rate limit by %s', async (_name, fetchUsage) => {
    fetchMock.mockResolvedValue(limited('60'));
    await expect(fetchUsage()).rejects.toBeInstanceOf(RateLimitedError);
  });

  it('is a rate limit even when Cloudflare sends it as a page', async () => {
    fetchMock.mockResolvedValue(new Response('<html>', { status: 429, headers: { 'Content-Type': 'text/html' } }));
    const credentials = { cookie: 'c', userAgent: 'u' } as never;
    await expect(grok.fetchUsage(credentials, AbortSignal.timeout(1000))).rejects.toBeInstanceOf(RateLimitedError);
  });

  it.each([
    ['Claude', () => claude.refresh({ refreshToken: 'r' } as never, AbortSignal.timeout(1000))],
    ['ChatGPT', () => chatgpt.refresh({ refreshToken: 'r', accountId: 'b' } as never, AbortSignal.timeout(1000))],
  ])('is reported as a rate limit by the %s token endpoint', async (_name, refresh) => {
    fetchMock.mockResolvedValue(limited('60'));
    await expect(refresh()).rejects.toBeInstanceOf(RateLimitedError);
  });
});
