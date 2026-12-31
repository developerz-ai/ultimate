### Added

- `@ultimat3/pwa`: a page can be answered from the service worker's copy first, with `workerStrategy` on its route. It opens at once on any network, still notices a new release, and a `refresh()` asks the server first. See [PWA and offline](https://github.com/developerz-ai/ultimate/wiki/PWA-And-Offline).
- `@ultimat3/pwa`: an installed app opens at the page you name (`pwa.startUrl`, `pwa.scope`), with icons you drew (`pwa.icons`, by purpose and size). A purpose you do not draw is generated from your source image as before.
- `@ultimat3/realtime`: an open socket need not outlive an authenticator that has stopped answering. With `configureAuthenticator(resolve, { reauthFailureLimitMs })` it is closed once its re-auth has had no answer for that long, and the page dials again by itself, spread out, still signed in. Not set, nothing changes.

### Fixed

- `@ultimat3/realtime`: a `sync` node says when it refuses a page by its origin, naming the origin that asked and the ones it admits. With a wrong `APP_URL` every live read stayed pending and no log said why. Once a minute for each origin, eight at most. The command it gives no longer sets `APP_URL` to whichever origin asked.
- `@ultimat3/realtime`: a page no longer misses rows of a table that a deploy adds. Opened on a new `sync` node while the old replicator still ran, it was never told of what was written there meanwhile, and nothing said so. A deploy that changes which tables there are, and the one that brings this release, now costs each open live query one re-read, as a crash does. Any other deploy costs none, as before.
- `@ultimat3/realtime`: a shutdown closes every socket though the bus answers no presence leave any more. It waited for them without end.
- `@ultimat3/pwa`: open tabs hear of a new release from the visit that first meets it. The browser could stop the service worker as soon as that page was answered, before the tabs were told, and they then heard of it on a later visit.
