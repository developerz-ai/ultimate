### Security

- `@ultimat3/auth`: `emailDomains` on `oidcLogin`, `discoverOAuthProvider` and `oidcIdentityProvider` names the domains an OpenID Connect issuer may vouch for, as `samlIdentityProvider` already did. An issuer registered without it links only to an account it already signs in, one of the org the sign-in names, or one with no org and no other provider.
- `@ultimat3/cli`: expired `x_sessions` rows are deleted 7 days after their absolute expiry.
