### Highlights

- **A key on the shared bus lasts as long as you put it for.** On NATS, `transport.shared.put(…, ttlMs)` was cut to a minute whatever `ttlMs` said, while the in-process bus kept it, so tests passed. Buckets made by earlier releases are raised in place, with old and new pods running side by side. Where your NATS user may not raise one, keys still end after its old limit, and the app says so at boot.

### Added

- `@ultimat3/pwa`: a page can be answered from the service worker's copy first, with `workerStrategy` on its route. It opens at once on any network, still notices a new release, and a `refresh()` asks the server first. See [PWA and offline](https://github.com/developerz-ai/ultimate/wiki/PWA-And-Offline).
- `@ultimat3/pwa`: an installed app opens at the page you name (`pwa.startUrl`, `pwa.scope`), with icons you drew (`pwa.icons`, by purpose and size). A purpose you do not draw is generated from your source image as before.
- `@ultimat3/realtime`: an open socket need not outlive an authenticator that has stopped answering. With `configureAuthenticator(resolve, { reauthFailureLimitMs })` it is closed once its re-auth has had no answer for that long, and the page dials again by itself, spread out, still signed in. Not set, nothing changes.

### Fixed

- `@ultimat3/realtime`: a `sync` node says when it refuses a page by its origin, naming the origin that asked and the ones it admits. With a wrong `APP_URL` every live read stayed pending and no log said why. Once a minute for each origin, eight at most. The command it gives no longer sets `APP_URL` to whichever origin asked.
- `@ultimat3/realtime`: a page of an events-only channel that comes back within a day is told truthfully whether it missed anything. Its position was lost after a minute on NATS, so it read its data again every time.
- `@ultimat3/realtime`: on NATS, a node that dies has its device sockets closed by a survivor whatever the heartbeat. With `heartbeatMs` of 20 seconds or more, `onClose` with `node lost` never ran, and with less only within the first minute.
- `@ultimat3/realtime`: a page no longer misses rows of a table that a deploy adds. Opened on a new `sync` node while the old replicator still ran, it was never told of what was written there meanwhile, and nothing said so. A deploy that changes which tables there are, and the one that brings this release, now costs each open live query one re-read, as a crash does. Any other deploy costs none, as before.
- `@ultimat3/realtime`: a shutdown closes every socket though the bus answers no presence leave any more. It waited for them without end.
- `@ultimat3/realtime`: two processes that create the presence bucket at the same moment with different settings no longer fail one of the two dials.
- `@ultimat3/pwa`: open tabs hear of a new release from the visit that first meets it. The browser could stop the service worker as soon as that page was answered, before the tabs were told, and they then heard of it on a later visit.

### Changed

- `@ultimat3/realtime`: the first process of this release makes one `STREAM.UPDATE` call on the presence bucket. A NATS user limited to the subjects the wiki listed before may not: the app works as it did, and says once at boot how to raise the limit. A NATS server that is only busy is asked again until the limit is raised. The call writes the stream's whole config, so an edit you make to that stream in the same moment can be undone: make it before the deploy or after. Each raise is logged with the limit before and after. The subject to grant is in [Realtime](https://github.com/developerz-ai/ultimate/wiki/Realtime).
