### Highlights

- **`x stop` finds an `x dev` whose server is still loading**: it used to answer that none runs, and the server then came up. Only the instant before `x dev` takes its lock is left.

### Added

- A new shipped guard, `hardcoded-secret`: a credential its issuer marks with a prefix (AWS, GitHub, Stripe live, Slack, npm, Anthropic, OpenAI, SendGrid, a private key), written into the code, a workflow or a committed env file. It reports only in an app that is there already and fails a new one; the value is never printed. `"hardcoded-secret": "off"` in `guards/shipped.json` turns it off ([Upgrading](https://github.com/developerz-ai/ultimate/wiki/Upgrading)).
- An installed app opens at `pwa.startUrl`, keeps to `pwa.scope` and shows your own `pwa.icons`, and a route's `workerStrategy` reaches the service worker ([PWA and offline](https://github.com/developerz-ai/ultimate/wiki/PWA-And-Offline)).

### Changed

- `x stop`, `x retire` and `x heavy` start in about a tenth of a second and hold 38 MB instead of 90: `x heavy run` stays beside the command it holds a place for.
- `x build --target docker` on a machine with no `docker` says so at once, before the static steps run ([x build](https://github.com/developerz-ai/ultimate/wiki/CLI-Reference-Ship)).
- `x db seed` warns, with the host, before it writes to a database on another machine from a shell that names no environment ([x db](https://github.com/developerz-ai/ultimate/wiki/CLI-Reference-Data)).
- `x deploy verify` says so at the first sample nothing answers, not only when `--timeout` has passed.

### Fixed

- A dependency patched with `bun patch` failed the image build: the Dockerfile `x new` writes dropped the `patches/` files before its install. `x upgrade` adds them to a `docker/Dockerfile` that still has the shipped line.
- `x deploy` with an image that cannot be found: the fix is the `x build` that makes it, or the `docker login` for the registry its name has, not the same command again.
- A project folder shared with a container: `x stop` and `x dev` on the host took the container's running `x dev` for a dead one. Both now name the container and print the command that stops it there ([x stop](https://github.com/developerz-ai/ultimate/wiki/CLI-Reference-Project)).
- An `x dev` stopped before its server had loaded exits 0, not 143.
- A `pwa` screenshot or shortcut icon with a query (`/assets/wide.png?v=2`) was a 404 in the manifest: it gets its hashed address, the query behind it.
- `PORT=abc` in an env file: `x dev` answered with a `docker run` line. The fix is now the command that finds the line, and neither it nor the refusal prints what is set there. `TRUSTED_PROXY_HOPS` is refused without its value too.
- `X_APP_IMPORT_UNRESOLVED` says which file a relative import likely meant: a typo away, or the same name one directory up or down.
- An `isr` page that answers `noStore(data, { keepStored: true })` leaves the stored copy in place.
- `x i18n check` reads the key of the mail block `blocks.link`.
- A page that threw under `x dev` before it reached its `defineRoute` handed its islands to the next page loaded, which then reported a missing island file that was never its own.
- `x shot` with an earlier page still loading took its picture before the new page had finished: images could be missing. It waits for the page it asked for.
- An embedded database whose lock file belongs to another user, as a container running as root leaves it, was opened with no lock. It is now refused with `X_DEV_STATE_UNWRITABLE`, which names the file to make writable.
- `x heavy run --short` gave its place back while a process the command had just started was still running, and the sweeps after a step's deadline and a killed gate could miss one the same way: Linux shows no environment for a program it is still loading, and an empty one was taken for somebody else's. It is asked again until the program is loaded.
