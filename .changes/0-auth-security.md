### Security

- `@ultimat3/auth`: `emailDomains` on `oidcLogin`, `discoverOAuthProvider` and `oidcIdentityProvider` names the domains an OpenID Connect issuer may vouch for, as `samlIdentityProvider` already did. An issuer registered without it links only to an account it already signs in, one of the org the sign-in names, or one with no org and no other provider.
- `@ultimat3/auth`: an account made by such an issuer opens to the people that issuer signs in, and to nobody who proves the address another way, until its `emailDomains` cover it. `x_accounts` gains a nullable `unproven_email`, added by the migrate step. [Which accounts, and the way back](https://github.com/developerz-ai/ultimate/wiki/Auth#an-account-an-issuer-made).
- `@ultimat3/auth`: a provider sign-in (`oidcLogin`, `oauthLogin`, SAML) records on its session the address the mount hands the leg, `leg.handle(request.raw, { ip: request.ctx.ip })`, which `x g sign-in` already wrote. It was dropped, and the session stored none unless `clientIp` was set.
- `@ultimat3/ai`: a provider's words reach an error with the API key removed first and cut to 300 characters after, on every path: an `error` inside a 200, a stream frame, a body that is not JSON.
- `@ultimat3/cli`: expired `x_sessions` rows are deleted 7 days after their absolute expiry.
