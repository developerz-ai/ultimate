### Fixed

- `@ultimat3/cli`: `/sw.js` has an ETag and is sent coded. A browser asks for it on each navigation, and after five minutes in an open tab, and got the whole file each time, plain, since it was `private` with nothing to compare. An unchanged worker is a 304 now.
- `@ultimat3/cli`: `/sw.js`, `/x-sw-register.js`, `/x-client-errors.js` and `/x-client-vitals.js` are served as built files are. For a signed-in visitor each of them asked for the session, was counted against the default rate limit and went out plain.
