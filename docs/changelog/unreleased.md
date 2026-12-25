# Unreleased

### Changed

- `@ultimat3/realtime`, `@ultimat3/cli`: an app that queues no write no longer downloads the offline outbox. Its page boot is 77.0 kB where it was 96.2 kB (gzip 26 and 33). The build decides it, from the code of the app's islands: one `useMutation`, `useOutbox` or `useRefusedWrites` anywhere, also in a package, and every page keeps the outbox. So does an app whose islands load code the build did not make. A write an earlier build of the app left on a visitor's disk is still sent: the page fetches the outbox for it (#1965).
