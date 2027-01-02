### Added

- `@ultimat3/auth`: `removeTotpEnrolment(auth, { actor, currentCode, ip })` takes an authenticator off an account, the counterpart of `confirmTotpEnrolment`. It asks for a code of the authenticator or one recovery code, clears the secret and the recovery codes, keeps the session that asked under a new cookie and ends every other one, in one write. Until now an app cleared `mfaSecret` itself after `completeMfa`, which signed out the person who had turned it off. An adapter of your own needs `replaceSecondFactor` for it, as for `confirmTotpEnrolment`.
- `@ultimat3/auth`: `RECENT_SIGN_IN_MS` is exported, the 15 minutes in which a sign-in adds the first authenticator without the password. A page can say it without a copy of the number.
