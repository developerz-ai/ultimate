### Fixed

- `@ultimat3/auth`: a first OAuth, OIDC or SAML sign-in writes the user, the verified address and the linked account together, so an interrupted one leaves nothing behind.
- `@ultimat3/auth`: a failed OpenID Connect discovery is not asked again for 30 seconds, and a blank `clientId` is refused at boot (`X_CONFIG_INVALID`).
- `@ultimat3/cli`: `x doctor` warns when a page needs a sign-in and `auth.signInPath` is not set.
