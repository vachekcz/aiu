import { FETCH_TIMEOUT_MS, lockName } from './collect.ts';
import type { withFileLock } from './lock.ts';
import { accountEmail, matchingAccounts } from './profiles.ts';
import { PROVIDER_NAMES } from './render.ts';
import { cancellable, type Logins } from './switch.ts';
import { accountId, LABEL_PATTERN, type Account, type LoginIO, type LoginResult, type Provider, type ProviderId } from './types.ts';
import type { UsageCache } from './usageCache.ts';

export interface LoginDeps {
  providers: Partial<Record<ProviderId, Provider<unknown>>>;
  listAccounts: () => Promise<Account[]>;
  upsertAccount: (account: Account) => Promise<void>;
  loadCredentials: (id: string) => Promise<unknown | null>;
  saveCredentials: (id: string, credentials: unknown) => Promise<void>;
  deleteCredentials: (id: string) => Promise<void>;
  io: LoginIO;
  lock: typeof withFileLock;
  /** Shares loaded limits between runs. */
  usageCache?: UsageCache;
  out: (text: string) => void;
  err: (text: string) => void;
}

const INVALID_LABEL =
  'Invalid label: use up to 64 lowercase letters, digits or "-_.@+" (e.g. "personal" or an e-mail), starting with a letter or digit.';

/** Whether the user signed in with the e-mail of this account. */
const hasEmailOf = (account: Account, { identity }: LoginResult<unknown>): boolean =>
  identity !== undefined && identity.toLowerCase() === accountEmail(account);

/** Whether the login is for the subscription stored under this id. Without a stored login any will do. */
async function continuesSubscription(
  deps: LoginDeps, provider: Provider<unknown>, id: string, result: LoginResult<unknown>,
): Promise<boolean> {
  if (!provider.sameSubscription) return true;
  const previous = await deps.loadCredentials(id);
  return previous === null || provider.sameSubscription(previous, result.credentials);
}

/**
 * The label for a login without --name: the known account with the same e-mail (a re-login),
 * otherwise the e-mail itself, lowercased like every label.
 */
function labelFromIdentity(
  providerId: ProviderId,
  identity: string | undefined,
  accounts: Account[],
): { label: string } | { error: string } {
  if (!identity) return { error: `${providerId} did not report the account e-mail` };
  const email = identity.toLowerCase();
  const known = accounts.filter(
    (account) => account.provider === providerId && account.identity?.toLowerCase() === email,
  );
  if (known.length > 1) {
    return { error: `Several ${providerId} accounts use ${identity} (${known.map((account) => account.label).join(', ')})` };
  }
  if (known[0]) return { label: known[0].label };
  if (!LABEL_PATTERN.test(email)) return { error: `The e-mail ${identity} cannot be used as a label` };
  return { label: email };
}

/** Stores a login and lists its account. Resolves to true when the account was not known yet. */
async function saveLogin(deps: LoginDeps, { provider, label }: Account, result: LoginResult<unknown>): Promise<boolean> {
  const account: Account = { provider, label, ...(result.identity ? { identity: result.identity } : {}) };
  const id = accountId(account);
  const isNew = !(await deps.listAccounts()).some((existing) => accountId(existing) === id);
  await deps.lock(lockName(id), async () => {
    await deps.saveCredentials(id, result.credentials);
    await deps.usageCache?.remove(id);
  });
  try {
    await deps.upsertAccount(account);
  } catch (error) {
    // Do not leave a secret behind that no account entry points to.
    if (isNew) await deps.deleteCredentials(id).catch(() => undefined);
    throw error;
  }
  return isNew;
}

/** `aiu login`. Where adding an account from the picker asks for a label, this wants --name. */
export async function loginCommand(deps: LoginDeps, providerName: string | undefined, name: string | undefined): Promise<number> {
  const supported = Object.keys(deps.providers);
  const provider = providerName && supported.includes(providerName) ? deps.providers[providerName as ProviderId] : undefined;
  if (!provider) {
    deps.err(`Unknown provider: ${providerName ?? '(none)'}. Use one of: ${supported.join(', ')}`);
    return 2;
  }
  if (name !== undefined && !LABEL_PATTERN.test(name)) {
    deps.err(INVALID_LABEL);
    return 2;
  }
  // Fail before the login prompts when the label could not be derived afterwards.
  if (name === undefined && !provider.reportsIdentity) {
    deps.err(`${provider.id} does not report the account e-mail; pass --name <label>.`);
    return 2;
  }
  const result = await provider.login(deps.io);
  const derived = name === undefined
    ? labelFromIdentity(provider.id, result.identity, await deps.listAccounts())
    : { label: name };
  if ('error' in derived) {
    deps.err(`${derived.error}; pass --name <label>.`);
    return 2;
  }
  // Only an explicit --name may replace another login.
  const conflict = name === undefined ? await labelConflict(deps, provider, derived.label, result) : undefined;
  if (conflict) {
    deps.err(`You signed in as ${result.identity}, but ${conflict}; pass --name <label>.`);
    return 2;
  }
  const account: Account = { provider: provider.id, label: derived.label };
  const isNew = await saveLogin(deps, account, result);
  deps.out(`${isNew ? 'Added' : 'Logged in again to'} ${accountId(account)}${result.identity ? ` (${result.identity})` : ''}`);
  return 0;
}

const LABEL_QUESTION = 'Label for this account, e.g. its e-mail: ';
/** For a login whose e-mail is taken or cannot be a label. */
const OTHER_LABEL_QUESTION = 'New label for this account, e.g. team: ';
const SHARED_EMAIL = 'aiu shows the limits of accounts that share an e-mail, but cannot switch to them.';

/** Asks until the label is valid and free to use. An empty answer takes the fallback. */
async function askLabel(
  io: LoginIO, question: string, conflict: (label: string) => Promise<string | undefined>, fallback = '',
): Promise<string> {
  while (true) {
    const label = (await io.prompt(question)).trim().toLowerCase() || fallback;
    if (!LABEL_PATTERN.test(label)) {
      io.print(INVALID_LABEL);
      continue;
    }
    const problem = await conflict(label);
    if (!problem) return label;
    io.print(`${problem}. Choose another label.`);
  }
}

/** Why saving the login under this label would overwrite something else. */
async function labelConflict(
  deps: LoginDeps, provider: Provider<unknown>, label: string, result?: LoginResult<unknown>,
): Promise<string | undefined> {
  const id = accountId({ provider: provider.id, label });
  const existing = (await deps.listAccounts()).find((account) => accountId(account) === id);
  if (!existing) return undefined;
  if (!result?.identity) return `${id} already exists`;
  if (!hasEmailOf(existing, result)) {
    const owner = accountEmail(existing);
    return `${id} already exists${owner ? ` for ${owner}` : ''}`;
  }
  return await continuesSubscription(deps, provider, id, result)
    ? undefined
    : `${id} is a different subscription with the same e-mail`;
}

/** The e-mail of the login, unless that account is already here: then the user decides what to do. */
async function labelForLogin(
  deps: LoginDeps, io: LoginIO, provider: Provider<unknown>, result: LoginResult<unknown>,
): Promise<string> {
  const email = result.identity?.toLowerCase();
  const conflict = (label: string) => labelConflict(deps, provider, label, result);
  const known = email ? matchingAccounts(await deps.listAccounts(), provider.id, email) : [];
  const [first] = known;
  if (first && known.length === 1) {
    const id = accountId(first);
    const problem = await conflict(first.label);
    if (problem) {
      io.print(`You signed in as ${email}. ${problem}. Choose another label.`);
      io.print(SHARED_EMAIL);
      return askLabel(io, OTHER_LABEL_QUESTION, conflict);
    }
    io.print(`You signed in as ${email}, which is already added as ${id}.`);
    io.print('To add a different account, press Ctrl+C and switch accounts in the browser first.');
    io.print(SHARED_EMAIL);
    return askLabel(io, `Press Enter to renew ${id}, or type a label to add this login as another account: `, conflict, first.label);
  }
  if (first) {
    io.print(`Several ${provider.id} accounts use ${email} (${known.map((account) => account.label).join(', ')}).`);
    return askLabel(io, 'Type one of these labels to renew it, or a new label to add another account: ', conflict);
  }
  if (email && LABEL_PATTERN.test(email) && !(await conflict(email))) return email;
  return askLabel(io, email ? OTHER_LABEL_QUESTION : LABEL_QUESTION, conflict);
}

/** Adds an account from the picker: like `aiu login`, but it asks where that command needs --name. */
async function addAccount(deps: LoginDeps, providerId: ProviderId): Promise<{ id: string; notice: string }> {
  const provider = deps.providers[providerId];
  if (!provider) throw new Error(`Unknown provider: ${providerId}`);
  return cancellable(async (signal) => {
    const failure = () => new Error('Login failed or cancelled. No account added.');
    /** A step the user can fail or cancel. The provider's reason stays out of the notice, as in `reauthorize`. */
    const attempt = async <T>(step: Promise<T>): Promise<T> => {
      const done = await step.then((value) => ({ value }), () => null);
      if (!done || signal.aborted) throw failure();
      return done.value;
    };
    const terminal: LoginIO = { ...deps.io, signal };
    const io: LoginIO = { ...terminal, prompt: (question, options) => attempt(terminal.prompt(question, options)) };
    const signIn = async () => {
      io.print(`Add a ${PROVIDER_NAMES[providerId]} account. Press Ctrl+C to cancel.`);
      if (provider.reportsIdentity) {
        const result = await attempt(provider.login(terminal));
        return { result, label: await labelForLogin(deps, io, provider, result) };
      }
      if (providerId === 'grok') {
        io.print('The Grok CLI account shows up by itself after grok login. This adds a grok.com session.');
      }
      const label = await askLabel(io, LABEL_QUESTION, (candidate) => labelConflict(deps, provider, candidate));
      return { label, result: await attempt(provider.login(terminal)) };
    };
    const { label, result } = await signIn();
    if (signal.aborted) throw failure();
    const account: Account = { provider: providerId, label };
    const id = accountId(account);
    const isNew = await saveLogin(deps, account, result);
    return { id, notice: isNew ? `✓ Added ${id}.` : `✓ Renewed the login of ${id}.` };
  });
}

/** Replace only the selected usage login, after checking the new identity and limits. */
async function reauthorize(deps: LoginDeps, account: Account) {
  const provider = deps.providers[account.provider];
  const id = accountId(account);
  const email = accountEmail(account);
  if (!provider?.reportsIdentity || !email) throw new Error('Cannot verify the account e-mail.');
  return cancellable(async (signal) => {
    deps.io.print(`Reauthorize ${id} as ${email}. Press Ctrl+C to cancel.`);
    const result = await provider.login({ ...deps.io, signal }).catch(() => {
      throw new Error('Login failed or cancelled. Saved login unchanged.');
    });
    signal.throwIfAborted();
    if (!hasEmailOf(account, result)) {
      throw new Error(`Login did not match ${email}. Saved login unchanged.`);
    }
    const snapshot = await provider.fetchUsage(
      result.credentials, AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
    ).catch(() => {
      throw new Error('Could not verify the new login. Saved login unchanged.');
    });
    // Do not hold the refresh lock while waiting for the browser.
    await deps.lock(lockName(id), async () => {
      const matches = matchingAccounts(await deps.listAccounts(), account.provider, email);
      if (matches.length !== 1 || accountId(matches[0]!) !== id) throw new Error('Account changed while signing in. Reopen aiu.');
      if (!await continuesSubscription(deps, provider, id, result)) {
        throw new Error('Different subscription. Saved login unchanged.');
      }
      signal.throwIfAborted();
      await deps.saveCredentials(id, result.credentials).catch(() => {
        throw new Error('Could not save the new login to Keychain.');
      });
      await deps.usageCache?.remove(id);
    });
    // A completed Keychain write cannot be cancelled. Keep its limits, but stop before switching.
    return { usage: { account, status: 'ok' as const, ...snapshot }, cancelled: signal.aborted };
  });
}

/** The logins that the picker and `aiu switch` can start. */
export const logins = (deps: LoginDeps): Logins => ({
  reauthorize: (account) => reauthorize(deps, account),
  add: (provider) => addAccount(deps, provider),
  services: Object.keys(deps.providers) as ProviderId[],
});
