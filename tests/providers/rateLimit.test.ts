import { describe, expect, it } from 'vitest';
import { checkResponse } from '../../src/providers/parsing.ts';
import { RateLimitedError } from '../../src/types.ts';
import { stubFetch } from '../helpers/fetch.ts';

stubFetch({ now: new Date('2026-12-24T10:00:00Z') });

function failure(status: number, retryAfter?: string): unknown {
  const response = new Response('', { status, headers: retryAfter ? { 'Retry-After': retryAfter } : {} });
  try {
    checkResponse(response, { what: 'Usage', expiredOn: [], expired: '' });
  } catch (error) {
    return error;
  }
  return null;
}

describe('HTTP 429', () => {
  it.each([
    ['120', 120_000],
    ['Thu, 24 Dec 2026 10:05:00 GMT', 300_000],
    ['soon', undefined],
    [undefined, undefined],
  ])('reads Retry-After %s', (header, expected) => {
    const error = failure(429, header);
    expect(error).toBeInstanceOf(RateLimitedError);
    expect((error as RateLimitedError).retryAfterMs).toBe(expected);
  });

  it('leaves other statuses as plain errors', () => {
    expect(failure(500, '120')).not.toBeInstanceOf(RateLimitedError);
  });
});
