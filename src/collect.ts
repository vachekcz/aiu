import type { withFileLock } from './lock.ts';
import {
  accountId,
  AuthExpiredError,
  BlockedError,
  RateLimitedError,
  type Account,
  type AccountUsage,
  type Provider,
  type ProviderId,
  type UsageSnapshot,
} from './types.ts';
import type { CacheEntry, UsageCache } from './usageCache.ts';

/** How long to wait for an answer about limits. */
export const FETCH_TIMEOUT_MS = 10_000;
/** Below the picker's refresh interval, so a single picker still loads on every tick. */
const CACHE_MAX_AGE_MS = 55_000;
/** Older limits are not worth showing when newer ones cannot be loaded. */
const STALE_MAX_AGE_MS = 60 * 60_000;
const PAUSE_MS = 60_000;
const PAUSE_LIMIT_MS = 15 * 60_000;
const RETRY_AFTER_LIMIT_MS = 60 * 60_000;

export interface CollectDeps {
  providers: Partial<Record<ProviderId, Provider<unknown>>>;
  loadCredentials: (id: string) => Promise<unknown | null>;
  saveCredentials: (id: string, credentials: unknown) => Promise<void>;
  now: () => Date;
  timeoutMs: number;
  /** Longer than timeoutMs: aborting a refresh after the server rotated the token would lose the new one. */
  refreshTimeoutMs: number;
  lock: typeof withFileLock;
  /** The caller gave up: stops usage requests and starts no new work. A token refresh already running still finishes. */
  signal?: AbortSignal;
  /** Shares loaded limits between runs. Without it every load asks the provider. */
  cache?: UsageCache;
  /** How old shared limits may be and still answer a load. */
  maxAgeMs?: number;
}

class MissingCredentialsError extends Error {}
class TimeoutError extends Error {}

/** Name of the per-account lock that guards token refreshes. */
export const lockName = (id: string): string => id.replaceAll('/', '__');

export const loginHint = (account: Account) => `aiu login ${account.provider} --name ${account.label}`;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError()), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

interface Loaded {
  snapshot: UsageSnapshot;
  fetchedAt?: Date;
  stale?: string;
  loginEndsAt?: Date;
}

/** The answer while the provider is not to be asked: the last limits, or the reason there are none. */
function duringPause({ last, blocked }: Required<Pick<CacheEntry, 'blocked'>> & CacheEntry, now: Date): Loaded {
  if (last && now.getTime() - last.fetchedAt.getTime() <= STALE_MAX_AGE_MS) return { ...last, stale: blocked.message };
  const seconds = Math.ceil((blocked.until.getTime() - now.getTime()) / 1000);
  const wait = seconds < 60 ? `${seconds}s` : `${Math.ceil(seconds / 60)}m`;
  throw new Error(`${blocked.message} (next try in ${wait})`);
}

/** Asks the provider unless another run has just done so or was told to wait. Call under the account lock. */
async function throughCache(id: string, deps: CollectDeps, ask: () => Promise<UsageSnapshot>): Promise<Loaded> {
  const { cache } = deps;
  if (!cache) return { snapshot: await ask() };
  const entry = await cache.read(id);
  const { last, blocked } = entry;
  if (blocked && blocked.until > deps.now()) return duringPause({ last, blocked }, deps.now());
  if (last && deps.now().getTime() - last.fetchedAt.getTime() < (deps.maxAgeMs ?? CACHE_MAX_AGE_MS)) return last;
  try {
    const snapshot = await ask();
    await cache.write(id, { last: { snapshot, fetchedAt: deps.now() } });
    return { snapshot };
  } catch (error) {
    if (!(error instanceof RateLimitedError)) throw error;
    const strikes = (blocked?.strikes ?? 0) + 1;
    const pause = Math.max(
      Math.min(PAUSE_MS * 2 ** (strikes - 1), PAUSE_LIMIT_MS),
      Math.min(error.retryAfterMs ?? 0, RETRY_AFTER_LIMIT_MS),
    );
    const next = { until: new Date(deps.now().getTime() + pause), strikes, message: error.message };
    await cache.write(id, { ...entry, blocked: next });
    return duringPause({ last, blocked: next }, deps.now());
  }
}

async function fetchAccount(account: Account, provider: Provider<unknown>, deps: CollectDeps): Promise<Loaded> {
  const id = accountId(account);
  // Load inside the lock: a concurrent run may just have rotated the tokens.
  return deps.lock(
    lockName(id),
    async () => {
      let credentials = await deps.loadCredentials(id);
      if (credentials === null) throw new MissingCredentialsError();

      const loaded = await throughCache(id, deps, async () => {
        const refresh = async () => {
          deps.signal?.throwIfAborted();
          credentials = await provider.refresh(credentials, AbortSignal.timeout(deps.refreshTimeoutMs));
          await deps.saveCredentials(id, credentials);
        };

        let refreshed = false;
        if (provider.needsRefresh(credentials, deps.now())) {
          await refresh();
          refreshed = true;
        }
        const fetchOnce = async () => {
          deps.signal?.throwIfAborted();
          const timeout = AbortSignal.timeout(deps.timeoutMs);
          return provider.fetchUsage(credentials, deps.signal ? AbortSignal.any([timeout, deps.signal]) : timeout);
        };
        try {
          return await fetchOnce();
        } catch (error) {
          if (!(error instanceof AuthExpiredError) || refreshed) throw error;
          await refresh();
          return fetchOnce();
        }
      });
      return { ...loaded, loginEndsAt: provider.loginEndsAt?.(credentials) };
    },
    { timeoutMs: deps.timeoutMs },
  );
}

function errorUsage(account: Account, error: unknown): AccountUsage {
  const row = (message: string, hint?: string): AccountUsage => ({
    account,
    status: 'error',
    message,
    ...(hint ? { hint, loginRequired: true } : {}),
  });
  if (error instanceof MissingCredentialsError) return row('No credentials stored', loginHint(account));
  if (error instanceof AuthExpiredError) return row('Login expired', loginHint(account));
  if (error instanceof BlockedError) return row('Unavailable (blocked)');
  if (error instanceof TimeoutError || (error instanceof Error && error.name === 'TimeoutError')) {
    return row('Timed out');
  }
  return row(error instanceof Error ? error.message : String(error));
}

export async function collectUsage(accounts: Account[], deps: CollectDeps): Promise<AccountUsage[]> {
  return Promise.all(
    accounts.map(async (account): Promise<AccountUsage> => {
      const provider = deps.providers[account.provider];
      if (!provider) return { account, status: 'error', message: 'Unknown provider' };
      try {
        const { snapshot, fetchedAt, stale, loginEndsAt } = await withTimeout(fetchAccount(account, provider, deps), deps.timeoutMs);
        return {
          account,
          status: 'ok',
          ...(snapshot.plan ? { plan: snapshot.plan } : {}),
          limits: snapshot.limits,
          ...(fetchedAt ? { fetchedAt } : {}),
          ...(stale ? { stale } : {}),
          ...(loginEndsAt ? { loginEndsAt } : {}),
        };
      } catch (error) {
        return errorUsage(account, error);
      }
    }),
  );
}
