### Highlights

- **A push device belongs to the sign-in that made it:** `pushSubscribe()` records the session, and signing out, revoking a session or disabling the account removes that session's devices through `@ultimat3/auth`'s new `onSessionEvent`; a rotation moves them.
- **A form post can answer with a text file:** `native.download` beside `success` saves something shown once (recovery codes, an export) as a `no-store` attachment, with scripting off and no `data:` URL.
