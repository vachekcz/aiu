/** Tolerant helpers for reading unofficial, loosely-typed JSON responses. */

import { AuthExpiredError, BlockedError, RateLimitedError, type LimitKind } from '../types.ts';

export type JsonRecord = Record<string, unknown>;

export const asRecord = (value: unknown): JsonRecord | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : null;

export const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

export const asNumber = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

export const asString = (value: unknown): string | null => (typeof value === 'string' ? value : null);

export function asDate(value: unknown): Date | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

const WEEK_SECONDS = 604_800;

/** A rolling window as a column label: "5h", "1d", "Week". */
export function windowLabel(seconds: number): string {
  if (seconds === WEEK_SECONDS) return 'Week';
  if (seconds % 86_400 === 0) return `${seconds / 86_400}d`;
  if (seconds % 3_600 === 0) return `${seconds / 3_600}h`;
  return `${Math.round(seconds / 60)}m`;
}

/** A window of a week or longer is the weekly allowance; anything shorter is the short rolling one. */
export const windowKind = (seconds: number): LimitKind => (seconds >= WEEK_SECONDS ? 'weekly' : 'session');

/** Retry-After is either seconds or an HTTP date. */
function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const ms = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

export interface ResponseCheck {
  /** Starts the messages, e.g. "Claude usage". */
  what: string;
  /** Statuses that mean the login no longer works, and what to say then. */
  expiredOn: number[];
  expired: string;
  /** Cloudflare guards the service, so an HTML 4xx page is its challenge or block. A new login would not fix that. */
  cloudflare?: boolean;
}

/** An HTML 5xx page is an outage, not a block. */
const isCloudflareBlock = (response: Response): boolean =>
  ((response.headers.get('content-type') ?? '').includes('text/html') && response.status < 500) || response.headers.has('cf-mitigated');

/** Throws the error for a failed request, so that every service reports the same failure the same way. */
export function checkResponse(response: Response, { what, expiredOn, expired, cloudflare }: ResponseCheck): void {
  if (response.ok) return;
  const failure = `${what} HTTP ${response.status}`;
  // A rate limit is one even when Cloudflare sends it as a page: it has to start the pause.
  if (response.status === 429) throw new RateLimitedError(failure, retryAfterMs(response.headers.get('retry-after')));
  if (cloudflare && isCloudflareBlock(response)) {
    throw new BlockedError(`${what} blocked by Cloudflare (HTTP ${response.status})`);
  }
  if (expiredOn.includes(response.status)) throw new AuthExpiredError(expired);
  throw new Error(failure);
}

export const isTimeout = (error: unknown): boolean =>
  error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');

/**
 * Reads a response body. The error for one that is cut off or malformed names the request only: the JSON
 * parser's own message quotes the body, which may hold tokens.
 */
export async function readBody<T>(what: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (isTimeout(error)) throw error;
    throw new Error(`Unexpected ${what} response`);
  }
}

/** The JSON body, whatever its shape. */
export const readJson = (response: Response, what: string): Promise<unknown> => readBody(what, () => response.json());
