import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  accountId,
  AuthExpiredError,
  BlockedError,
  LABEL_PATTERN,
  severityForPercent,
  type Account,
  type AccountUsage,
  type Limit,
  type UsageSnapshot,
} from '../types.ts';
import { asArray, asDate, asNumber, asRecord, asString } from './parsing.ts';

// The signed-in `grok` CLI already has a session in ~/.grok/auth.json. Its /usage screen reads
// GET {proxy}/billing?format=credits. aiu only sends that access token. It never refreshes it and
// never writes the file back: a refresh rotates the token and can sign the CLI out.
const DEFAULT_PROXY = 'https://cli-chat-proxy.grok.com/v1';
const LOGIN_HINT = 'grok login';

export interface GrokCliDeps {
  /** Grok home, usually ~/.grok or $GROK_HOME. */
  home: string;
  fetch: typeof fetch;
  timeoutMs: number;
  /** Overrides GROK_CLI_CHAT_PROXY_BASE_URL and the default proxy. */
  baseUrl?: string;
  /** The caller gave up: aborts the requests. */
  signal?: AbortSignal;
}

interface CliSession {
  token: string;
  email: string | null;
}

/** Weekly pool from `billing?format=credits`, or the older monthly allowance when that is all the body has. */
export function parseGrokCliBilling(json: unknown): UsageSnapshot {
  const config = asRecord(asRecord(json)?.config);
  if (!config) return { limits: [] };

  const periodType = asString(asRecord(config.currentPeriod)?.type);
  const resetsAt = asDate(asRecord(config.currentPeriod)?.end) ?? asDate(config.billingPeriodEnd);
  const reported = asNumber(config.creditUsagePercent);
  const monthly = monthlyPercent(config);
  const percent = reported ?? (periodType ? 0 : monthly);
  if (percent === null) return { limits: [] };

  const monthlyOnly = reported === null && !periodType;
  const clamped = Math.min(100, Math.max(0, percent));
  const detail = detailOf(config);
  return {
    limits: [
      {
        label: monthlyOnly || periodType?.endsWith('_MONTHLY') ? 'Month' : 'Week',
        kind: 'weekly',
        percent: clamped,
        severity: severityForPercent(clamped),
        resetsAt,
        ...(detail ? { detail } : {}),
      },
    ],
  };
}

/** Plan name from the CLI's `/settings` payload. */
export function parseGrokCliPlan(json: unknown): string | null {
  const root = asRecord(json);
  const display = asString(root?.subscription_tier_display);
  if (display) return display;
  const tier = asString(root?.subscription_tier);
  return tier || null;
}

/**
 * The Grok CLI's signed-in account, or null when `grok login` has not been done.
 * A failure becomes an error row and never rejects: one account must not fail `aiu`.
 */
export async function collectGrokCliUsage(deps: GrokCliDeps): Promise<AccountUsage | null> {
  const loaded = await loadSession(deps.home);
  if (loaded === null) return null;
  if ('error' in loaded) return errorUsage(accountFor(null), loaded.error);

  const account = accountFor(loaded.session.email);
  try {
    const snapshot = await fetchUsage(loaded.session.token, deps);
    return { account, status: 'ok', ...(snapshot.plan ? { plan: snapshot.plan } : {}), limits: snapshot.limits };
  } catch (error) {
    return errorUsage(account, error);
  }
}

/** Drops the CLI row when an account with the same id was added through `aiu login`. */
export function mergeGrokCliUsage(usages: AccountUsage[], cli: AccountUsage | null): AccountUsage[] {
  if (!cli) return usages;
  if (usages.some((usage) => accountId(usage.account) === accountId(cli.account))) return usages;
  return [...usages, cli];
}

function monthlyPercent(config: Record<string, unknown>): number | null {
  const limit = cents(config.monthlyLimit);
  const used = cents(config.used);
  if (limit === null || limit <= 0) return null;
  return ((used ?? 0) / limit) * 100;
}

/** Product shares of the one pool, plus prepaid balance and on-demand spend when they are not zero. */
function detailOf(config: Record<string, unknown>): string | null {
  const parts: string[] = [];
  for (const entry of asArray(config.productUsage)) {
    const record = asRecord(entry);
    const name = productLabel(asString(record?.product));
    const share = asNumber(record?.usagePercent) ?? 0;
    if (!name || share <= 0) continue;
    parts.push(`${name} ${formatShare(share)}`);
  }
  const cap = cents(config.onDemandCap);
  const spent = cents(config.onDemandUsed);
  if ((cap ?? 0) > 0 || (spent ?? 0) > 0) {
    const used = dollars(spent ?? 0);
    parts.push(cap && cap > 0 ? `on demand ${used} / ${dollars(cap)}` : `on demand ${used}`);
  }
  const prepaid = cents(config.prepaidBalance);
  if (prepaid !== null && prepaid !== 0) parts.push(`prepaid ${dollars(prepaid)}`);
  return parts.length > 0 ? parts.join(' · ') : null;
}

function productLabel(raw: string | null): string | null {
  if (!raw) return null;
  const stripped = raw.startsWith('PRODUCT_') ? raw.slice('PRODUCT_'.length) : raw;
  const words = stripped.replaceAll('_', ' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2').trim();
  if (!words || /^unspecified$/i.test(words)) return null;
  return words
    .split(/\s+/)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(' ');
}

function formatShare(percent: number): string {
  const rounded = Math.round(percent * 10) / 10;
  const text = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
  return `${text} %`;
}

/** A `{val}` amount in US cents. proto3 omits a zero, and an int64 may arrive as a string. */
function cents(value: unknown): number | null {
  const record = asRecord(value);
  if (!record) return null;
  if (record.val === undefined || record.val === null) return 0;
  const numeric = asNumber(record.val);
  if (numeric !== null) return numeric;
  const text = asString(record.val);
  if (text && /^-?\d+$/.test(text)) return Number(text);
  return null;
}

function dollars(amount: number): string {
  return `$${(Math.abs(amount) / 100).toFixed(2)}`;
}

function accountFor(email: string | null): Account {
  const label = email?.toLowerCase() ?? '';
  return {
    provider: 'grok',
    label: LABEL_PATTERN.test(label) ? label : 'cli',
    ...(email ? { identity: email } : {}),
  };
}

function errorUsage(account: Account, error: unknown): AccountUsage {
  if (error instanceof AuthExpiredError) return { account, status: 'error', message: 'Login expired', hint: LOGIN_HINT, loginRequired: true };
  if (error instanceof BlockedError) return { account, status: 'error', message: 'Unavailable (blocked)' };
  if (isTimeout(error)) return { account, status: 'error', message: 'Timed out' };
  return { account, status: 'error', message: error instanceof Error ? error.message : String(error) };
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

/** Identify a CLI profile without fetching billing information or refreshing its login. */
export async function grokEmail(home: string): Promise<string | null> {
  const loaded = await loadSession(home);
  return loaded && 'session' in loaded ? loaded.session.email : null;
}

async function loadSession(home: string): Promise<{ session: CliSession } | { error: string } | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(join(home, 'auth.json'), 'utf8'));
  } catch (error) {
    if (isEnoent(error)) return null;
    return { error: 'Could not read the Grok login' };
  }
  const session = pickSession(parsed);
  return session ? { session } : null;
}

/** Newest first-party CLI login. Other entries in the file are not billing credentials. */
function pickSession(json: unknown): CliSession | null {
  const root = asRecord(json);
  if (!root) return null;
  const sessions = Object.entries(root).flatMap(([id, value]) => {
    const record = asRecord(value);
    const token = asString(record?.key);
    const issuer = id.split('::')[0] ?? '';
    if (!record || !token || (issuer !== 'https://auth.x.ai' && issuer !== 'https://accounts.x.ai/sign-in')) return [];
    return [
      {
        token,
        email: asString(record.email),
        sortKey: asString(record.expires_at) ?? asString(record.create_time) ?? '',
      },
    ];
  });
  sessions.sort((first, second) => second.sortKey.localeCompare(first.sortKey));
  const chosen = sessions[0];
  return chosen ? { token: chosen.token, email: chosen.email } : null;
}

async function clientVersion(home: string): Promise<string | null> {
  try {
    const version = asString(asRecord(JSON.parse(await readFile(join(home, 'version.json'), 'utf8')))?.version);
    return version && /^\d+(?:\.\d+)+$/.test(version) ? version : null;
  } catch {
    return null;
  }
}

function proxyBase(deps: GrokCliDeps): string {
  const configured = deps.baseUrl ?? process.env.GROK_CLI_CHAT_PROXY_BASE_URL;
  return (configured && configured.trim() ? configured : DEFAULT_PROXY).replace(/\/$/, '');
}

async function fetchUsage(token: string, deps: GrokCliDeps): Promise<UsageSnapshot> {
  const base = proxyBase(deps);
  const timeout = AbortSignal.timeout(deps.timeoutMs);
  const signal = deps.signal ? AbortSignal.any([timeout, deps.signal]) : timeout;
  const version = await clientVersion(deps.home);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    'x-grok-client-surface': 'grok-build',
    ...(version ? { 'x-grok-client-version': version } : {}),
  };
  const billing = await deps.fetch(`${base}/billing?format=credits`, { headers, signal });
  checkResponse(billing);
  const snapshot = parseGrokCliBilling(await readJson(billing));
  const settings = await deps.fetch(`${base}/settings`, { headers, signal }).catch(() => null);
  if (settings?.ok) {
    const plan = parseGrokCliPlan(await readJson(settings).catch(() => null));
    if (plan) snapshot.plan = plan;
  }
  return snapshot;
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new Error('Unexpected Grok usage response');
  }
}

function checkResponse(response: Response): void {
  if (response.ok) return;
  const contentType = response.headers.get('content-type') ?? '';
  if ((contentType.includes('text/html') && response.status < 500) || response.headers.has('cf-mitigated')) {
    throw new BlockedError(`Grok usage blocked by Cloudflare (HTTP ${response.status})`);
  }
  if (response.status === 401 || response.status === 403) throw new AuthExpiredError('Grok rejected the login');
  throw new Error(`Grok usage HTTP ${response.status}`);
}

function isEnoent(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}
