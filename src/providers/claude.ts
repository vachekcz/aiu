import { createPkce, createState } from '../oauth/pkce.ts';
import { severityForPercent, type Limit, type LimitKind, type LoginIO, type Provider, type Severity, type UsageSnapshot } from '../types.ts';
import { asArray, asDate, asNumber, asRecord, asString, checkResponse, readJson } from './parsing.ts';

// OAuth parameters of Claude Code (verified against Claude Code 2.1.327).
const CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const AUTHORIZE_URL = 'https://claude.com/cai/oauth/authorize';
const TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
const REDIRECT_URI = 'https://platform.claude.com/oauth/code/callback';
// The usage endpoint needs only user:profile. Requesting user:inference would let the token run
// models and makes claude.ai require a personal Pro/Max/Ultra plan before it grants the login.
const SCOPES = ['user:profile'];
const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const OAUTH_BETA = 'oauth-2025-04-20';
const REFRESH_MARGIN_MS = 60_000;

export interface ClaudeCredentials {
  accessToken: string;
  refreshToken: string;
  /** Milliseconds since epoch. */
  expiresAt: number;
  /** When the refresh token ends, in milliseconds since epoch. Missing when the server has not said so. */
  loginEndsAt?: number;
}

const SEVERITIES: readonly Severity[] = ['normal', 'warning', 'critical'];

const KINDS: Record<string, LimitKind> = { session: 'session', weekly_all: 'weekly', weekly_scoped: 'model' };

const modelName = (scope: unknown): string | null =>
  asString(asRecord(asRecord(asRecord(scope)?.model))?.display_name);

/**
 * Fallback for kinds this version does not know: the coarser group still says what the limit gates.
 * A weekly limit scoped to something other than a model (e.g. a surface) stays unclassified.
 */
function kindFromGroup(group: string | null, scope: unknown): LimitKind | undefined {
  if (group === 'session') return 'session';
  if (group !== 'weekly') return undefined;
  if (!asRecord(scope)) return 'weekly';
  return modelName(scope) ? 'model' : undefined;
}

function labelFor(kind: string, scope: unknown): string {
  if (kind === 'session') return '5h';
  if (kind === 'weekly_all') return 'Week (all)';
  const model = modelName(scope);
  if (kind === 'weekly_scoped') return model ? `Week (${model})` : 'Week (scoped)';
  // Unknown kind scoped to a model: name it by the model, so two such models do not share one label.
  return model ? `Week (${model})` : kind;
}

function limitFromEntry(entry: unknown): Limit | null {
  const record = asRecord(entry);
  const percent = asNumber(record?.percent);
  if (!record || percent === null) return null;
  const severity = asString(record.severity);
  const rawKind = asString(record.kind) ?? '';
  const kind = Object.hasOwn(KINDS, rawKind) ? KINDS[rawKind] : kindFromGroup(asString(record.group), record.scope);
  return {
    label: labelFor(asString(record.kind) ?? 'limit', record.scope),
    ...(kind ? { kind } : {}),
    percent,
    severity: SEVERITIES.includes(severity as Severity) ? (severity as Severity) : severityForPercent(percent),
    resetsAt: asDate(record.resets_at),
  };
}

function legacyLimit(label: string, kind: LimitKind, window: unknown): Limit | null {
  const record = asRecord(window);
  const percent = asNumber(record?.utilization);
  if (percent === null) return null;
  return { label, kind, percent, severity: severityForPercent(percent), resetsAt: asDate(record?.resets_at) };
}

export function parseClaudeUsage(json: unknown): UsageSnapshot {
  const root = asRecord(json);
  if (!root) return { limits: [] };
  if (Array.isArray(root.limits)) {
    return { limits: asArray(root.limits).map(limitFromEntry).filter((limit) => limit !== null) };
  }
  const legacy = [legacyLimit('5h', 'session', root.five_hour), legacyLimit('Week (all)', 'weekly', root.seven_day)];
  return { limits: legacy.filter((limit) => limit !== null) };
}

export function buildClaudeAuthorizeUrl(challenge: string, state: string, loginHint?: string): string {
  const url = new URL(AUTHORIZE_URL);
  url.search = new URLSearchParams({
    code: 'true',
    client_id: CLIENT_ID,
    response_type: 'code',
    redirect_uri: REDIRECT_URI,
    scope: SCOPES.join(' '),
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
    ...(loginHint ? { login_hint: loginHint } : {}),
  }).toString();
  return url.toString();
}

/**
 * A signed-in browser offers only its own account and ignores the hint, and no URL parameter makes it ask.
 * A private window starts signed out unless another one is open: browsers such as Chrome share the session
 * between them. Not every browser can open one from the command line, so the user does it.
 */
async function offerPrivateLogin(io: LoginIO, url: string, email: string): Promise<void> {
  const copied = await io.copy(url);
  io.print(`${copied ? 'The sign-in link is copied.' : 'Copy the link below.'} `
    + `Close any private browser windows, paste it into a new one and sign in as ${email}.`);
  io.print('If claude.ai e-mails you a link, open it in that window too.');
  io.print(`If your browser already uses that account, you can open the link there directly:\n${url}`);
}

async function openLogin(io: LoginIO, url: string): Promise<void> {
  io.print('Sign in to Claude in your browser.');
  io.print('To use a different account, switch accounts on claude.ai first or use a private window.');
  io.print(`If the browser does not open, visit:\n${url}`);
  await io.openUrl(url);
}

async function requestTokens(body: Record<string, string>, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const response = await fetch(TOKEN_URL, {
    method: 'POST',
    ...(signal ? { signal } : {}),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  checkResponse(response, {
    what: 'Claude token request',
    expiredOn: [400, 401],
    expired: `Claude token request rejected (HTTP ${response.status})`,
  });
  return asRecord(await readJson(response, 'Claude token')) ?? {};
}

function credentialsFrom(tokens: Record<string, unknown>, previous?: ClaudeCredentials): ClaudeCredentials {
  const accessToken = asString(tokens.access_token);
  const refreshToken = asString(tokens.refresh_token) ?? previous?.refreshToken;
  const expiresIn = asNumber(tokens.expires_in);
  if (!accessToken || !refreshToken) throw new Error('Unexpected Claude token response');
  // An unknown expiry counts as expired: the next run refreshes the token instead of losing it now.
  const expiresAt = expiresIn === null ? 0 : Date.now() + expiresIn * 1000;
  const loginEndsIn = asNumber(tokens.refresh_token_expires_in);
  const loginEndsAt = loginEndsIn === null ? previous?.loginEndsAt : Date.now() + loginEndsIn * 1000;
  return { accessToken, refreshToken, expiresAt, ...(loginEndsAt === undefined ? {} : { loginEndsAt }) };
}

export const claudeProvider: Provider<ClaudeCredentials> = {
  id: 'claude',
  reportsIdentity: true,

  async login(io) {
    io.signal?.throwIfAborted();
    const { verifier, challenge } = createPkce();
    const state = createState();
    const url = buildClaudeAuthorizeUrl(challenge, state, io.loginHint);
    await (io.loginHint ? offerPrivateLogin(io, url, io.loginHint) : openLogin(io, url));

    io.signal?.throwIfAborted();
    const pasted = (await io.prompt('Paste the code shown after login: ', { secret: true })).trim();
    io.signal?.throwIfAborted();
    const [code, returnedState] = pasted.split('#');
    if (!code || !returnedState) throw new Error('Paste the whole code shown after login, including the part after "#"');
    if (returnedState !== state) throw new Error('OAuth state mismatch');

    const tokens = await requestTokens(
      {
        grant_type: 'authorization_code',
        code,
        redirect_uri: REDIRECT_URI,
        client_id: CLIENT_ID,
        code_verifier: verifier,
        state,
      },
      io.signal,
    );
    const identity = asString(asRecord(tokens.account)?.email_address) ?? undefined;
    return { credentials: credentialsFrom(tokens), ...(identity ? { identity } : {}) };
  },

  needsRefresh(credentials, now) {
    return credentials.expiresAt - REFRESH_MARGIN_MS <= now.getTime();
  },

  async refresh(credentials, signal) {
    const tokens = await requestTokens(
      // No scope: the server keeps what the login granted, so a later change of SCOPES
      // cannot break existing logins with invalid_scope.
      { grant_type: 'refresh_token', refresh_token: credentials.refreshToken, client_id: CLIENT_ID },
      signal,
    );
    return credentialsFrom(tokens, credentials);
  },

  loginEndsAt: ({ loginEndsAt }) => (loginEndsAt === undefined ? undefined : new Date(loginEndsAt)),

  async fetchUsage(credentials, signal) {
    const response = await fetch(USAGE_URL, {
      headers: {
        Authorization: `Bearer ${credentials.accessToken}`,
        'anthropic-beta': OAUTH_BETA,
        'Content-Type': 'application/json',
      },
      signal,
    });
    checkResponse(response, { what: 'Claude usage', expiredOn: [401], expired: 'Claude rejected the access token' });
    return parseClaudeUsage(await readJson(response, 'Claude usage'));
  },
};
