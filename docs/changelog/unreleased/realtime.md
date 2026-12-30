### Highlights

- **A key on the shared bus lasts as long as you put it for.** On NATS, `transport.shared.put(…, ttlMs)` was cut to a minute whatever `ttlMs` said, while the in-process bus kept it, so tests passed. Buckets made by earlier releases are raised in place, with old and new pods running side by side.

### Added

- `@ultimat3/pwa`: a page can be answered from the service worker's copy first, with `workerStrategy` on its route. It opens at once on any network, still notices a new release, and a `refresh()` gets the server's page. See [PWA and offline](https://github.com/developerz-ai/ultimate/wiki/PWA-And-Offline).
- `@ultimat3/pwa`: an installed app opens at the page you name (`pwa.startUrl`, `pwa.scope`), with icons you drew (`pwa.icons`, by purpose and size). A purpose you do not draw is generated from your source image as before.
- `@ultimat3/realtime`: an open socket need not outlive an authenticator that has stopped answering. With `configureAuthenticator(resolve, { reauthFailureLimitMs })` it is closed once its re-auth has had no answer for that long, and the page dials again by itself, spread out, still signed in. Not set, nothing changes.

### Fixed

- `@ultimat3/realtime`: a `sync` node says when it refuses a page by its origin, naming the origin that asked and the `APP_URL` that would admit it. With a wrong `APP_URL` every live read stayed pending and no log said why. Once a minute for each origin, eight at most.
- `@ultimat3/realtime`: a page of an events-only channel that comes back within a day is told truthfully whether it missed anything. Its position was lost after a minute on NATS, so it read its data again every time.
- `@ultimat3/realtime`: on NATS, a node that dies has its device sockets closed by a survivor whatever the heartbeat. With `heartbeatMs` of 20 seconds or more, `onClose` with `node lost` never ran, and with less only within the first minute.
- `@ultimat3/realtime`: two processes that create the presence bucket at the same moment with different settings no longer fail one of the two dials.

### Changed

- `@ultimat3/realtime`: the first process of this release makes one `STREAM.UPDATE` call on the presence bucket. A NATS user limited to the subjects the wiki listed before may not: the app works as it did, and says once at boot how to raise the limit. A NATS server that is only busy is asked again until the limit is raised. The subject to grant is in [Realtime](https://github.com/developerz-ai/ultimate/wiki/Realtime).
