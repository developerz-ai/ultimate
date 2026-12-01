// The public surface this package's README promises. A name the README documents and `index.ts`
// does not re-export is a call an app cannot make — the failure this file exists to catch.

import { describe, expect, test } from 'bun:test';
import * as auth from './index';
import * as handoff from './mfa-handoff';
import { BUILTIN_OAUTH_PROVIDER_IDS as declared } from './oauth-builtins';

describe('@ultimat3/auth public surface', () => {
  test('re-exports `BUILTIN_OAUTH_PROVIDER_IDS`, the list README.md tells an app to read', () => {
    expect(auth.BUILTIN_OAUTH_PROVIDER_IDS).toBe(declared);
  });

  // One MFA challenge cookie: an app's own first leg (a password form) writes the cookie the
  // built-in callbacks write, so the write half is public beside the read half.
  test('re-exports the whole MFA challenge cookie set: name, of, write, read, clear', () => {
    expect(auth.MFA_CHALLENGE_COOKIE).toBe(handoff.MFA_CHALLENGE_COOKIE);
    expect(auth.mfaChallengeOf).toBe(handoff.mfaChallengeOf);
    expect(auth.mfaChallengeCookie).toBe(handoff.mfaChallengeCookie);
    expect(auth.readMfaChallenge).toBe(handoff.readMfaChallenge);
    expect(auth.clearMfaChallengeCookie).toBe(handoff.clearMfaChallengeCookie);
    const cookie = auth.mfaChallengeCookie('sealed').split(';')[0] ?? '';
    const request = new Request('https://app.test/', { headers: { cookie } });
    expect(auth.readMfaChallenge(request)).toBe('sealed');
  });

  // Apple left the built-ins in 26.0.0 (#709): it POSTs its callback, and both callback routes are
  // GET, so it could never complete a sign-in. An app that wants it registers its own.
  test('it is the two shipped ids, frozen — apple is not one of them', () => {
    expect([...auth.BUILTIN_OAUTH_PROVIDER_IDS]).toEqual(['github', 'google']);
    expect('APPLE_PROVIDER' in auth).toBe(false);
    expect(Object.isFrozen(auth.BUILTIN_OAUTH_PROVIDER_IDS)).toBe(true);
  });

  // The one-read session check `authenticate` runs, for a hook that needs the session and the user
  // themselves: one join on an adapter with `getSessionWithUser`, never two sequential reads.
  test('re-exports verifySessionWithUser', () => {
    expect(typeof auth.verifySessionWithUser).toBe('function');
  });

  // An app that joins rows of its own to that read: the select list and mapper the adapter uses.
  test('re-exports SESSION_WITH_USER_COLUMNS and sessionWithUserOf', () => {
    expect(typeof auth.sessionWithUserOf).toBe('function');
    expect(auth.SESSION_WITH_USER_COLUMNS).toBeDefined();
  });

  test('v31: the app API only — no error factory, code list, schema or internal default', () => {
    const internal = [
      'API_KEY_NAMESPACE',
      'AUTH_CODE_TTL_MS',
      'AUTH_ERROR_CODES',
      'AUTH_ERROR_TITLES',
      'AUTH_SERVER_METADATA_WELL_KNOWN',
      'AUTH_SUBJECT_COLUMNS',
      'AccountSchema',
      'DEFAULT_MFA_ISSUER',
      'DEFAULT_PASSKEY_CHALLENGE_TTL_MS',
      'DEFAULT_PASSWORD_PARAMS',
      'DEFAULT_SAML_EMAIL_ATTRIBUTES',
      'DEFAULT_SAML_NAME_ATTRIBUTES',
      'DEFAULT_SAML_SKEW_MS',
      'SessionSchema',
      'UserSchema',
      'VerificationSchema',
      'authLimiterNotShared',
      'authLimiterPolicyMismatch',
      'decodeIdToken',
      'idTokenEmailVerified',
      'listDevices',
      'mfaRequiredUnenforceable',
      'mfaSecretInvalid',
      'mfaSecretUnsealed',
      'oauthAccountNotLinked',
      'oauthLinkingDisabled',
      'oauthProviderDuplicate',
      'oauthStateInvalid',
      'oauthTokenInvalid',
      'verificationPurposeNames',
    ];
    expect(internal.filter((name) => name in auth)).toEqual([]);
  });

  test('both built-in providers and the TOTP parameters README.md documents stay', () => {
    for (const name of [
      'GITHUB_PROVIDER',
      'GOOGLE_PROVIDER',
      'TOTP_DIGITS',
      'TOTP_DRIFT_STEPS',
      'TOTP_STEP_SECONDS',
    ]) {
      expect(name in auth).toBe(true);
    }
  });
});
