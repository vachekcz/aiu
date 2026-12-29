import type { ProfileStatus } from '../../src/profiles.ts';

/** What `ProfileDeps.status` answers for a CLI profile signed in with this e-mail, or for a signed-out one. */
export const signedInAs = (email: string | null, endsAt?: Date): ProfileStatus | null =>
  email === null ? null : { email, ...(endsAt ? { endsAt } : {}) };

/** A Claude profile that still names its account, although the login has ended. */
export const endedLogin = (email: string): ProfileStatus => ({ email, ended: true });
