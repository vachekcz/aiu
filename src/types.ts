export type ProviderId = 'claude' | 'chatgpt' | 'grok';

export type Severity = 'normal' | 'warning' | 'critical';

/** How close a limit is to being used up; providers set it, the renderer only colours by it. */
export function severityForPercent(percent: number): Severity {
  if (percent >= 80) return 'critical';
  if (percent >= 50) return 'warning';
  return 'normal';
}

/**
 * What a limit gates: the short rolling window (Claude 5h), the weekly allowance, or one model only.
 * The recommendation needs it; anything else stays unset.
 */
export type LimitKind = 'session' | 'weekly' | 'model';

export interface Limit {
  label: string;
  kind?: LimitKind;
  percent: number | null;
  resetsAt: Date | null;
  severity: Severity;
  detail?: string;
}

export interface Account {
  provider: ProviderId;
  label: string;
  identity?: string;
}

// Labels are also Keychain item names and directory names under the CLI profile root.
export const LABEL_PATTERN = /^[a-z0-9][a-z0-9_.@+-]{0,63}$/;

export const accountId = (account: Pick<Account, 'provider' | 'label'>): string =>
  `${account.provider}/${account.label}`;

export interface UsageSnapshot {
  plan?: string;
  limits: Limit[];
}

export type AccountUsage =
  | {
      account: Account;
      status: 'ok';
      plan?: string;
      limits: Limit[];
      /** Set when the limits come from an earlier load, by this run or another one. */
      fetchedAt?: Date;
      /** Why newer limits could not be loaded. */
      stale?: string;
      /** When the login that reads the limits ends at the latest, if the provider said so. */
      loginEndsAt?: Date;
    }
  | { account: Account; status: 'error'; message: string; hint?: string; loginRequired?: true };

export const needsLogin = (usage: AccountUsage): boolean => usage.status === 'error' && usage.loginRequired === true;

/**
 * Whether a switch to the account first looks for a signed-in CLI profile and renews the expired usage login
 * only without one. The active account has nothing to switch to, so there Enter still renews.
 */
export const switchesWithoutUsageLogin = ({ account }: AccountUsage, active: boolean): boolean =>
  account.provider === 'claude' && !active;

export interface LoginIO {
  signal?: AbortSignal;
  /** The e-mail that has to sign in, when renewing a known account. Only Claude uses it. */
  loginHint?: string;
  print(message: string): void;
  /** With secret, the typed or pasted answer is not echoed to the terminal. */
  prompt(question: string, options?: { secret?: boolean }): Promise<string>;
  openUrl(url: string): Promise<void>;
  /** Puts the text in the clipboard. Resolves to false when that fails. */
  copy(text: string): Promise<boolean>;
}

export interface LoginResult<C> {
  credentials: C;
  identity?: string;
}

export interface Provider<C> {
  id: ProviderId;
  /** login() returns the account e-mail as identity, so `aiu login` can label the account without --name. */
  reportsIdentity?: boolean;
  /** Verify a provider-specific subscription identifier in addition to the e-mail on re-login. */
  sameSubscription?(previous: C, next: C): boolean;
  login(io: LoginIO): Promise<LoginResult<C>>;
  needsRefresh(credentials: C, now: Date): boolean;
  /** When the login itself ends at the latest and the user has to sign in again. Unset when unknown. */
  loginEndsAt?(credentials: C): Date | undefined;
  /** Throws AuthExpiredError when the provider rejects the refresh token. */
  refresh(credentials: C, signal: AbortSignal): Promise<C>;
  fetchUsage(credentials: C, signal: AbortSignal): Promise<UsageSnapshot>;
}

/** HTTP 429: the provider wants fewer requests. */
export class RateLimitedError extends Error {
  override name = 'RateLimitedError';
  readonly retryAfterMs: number | undefined;

  constructor(message: string, retryAfterMs?: number) {
    super(message);
    this.retryAfterMs = retryAfterMs;
  }
}

/** The stored login is no longer valid; the user has to log in again. */
export class AuthExpiredError extends Error {
  override name = 'AuthExpiredError';
}

/** The provider refused the request for a non-auth reason, e.g. a Cloudflare challenge. */
export class BlockedError extends Error {
  override name = 'BlockedError';
}
