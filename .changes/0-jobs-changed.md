### Changed

- `@ultimat3/jobs`: cancelling a run that owes an undo answers `ready` or `running`, and the row ends `cancelled` after the last undo. The attempt that did it reports `outcome: 'interrupted'` with `cancelled: true` beside it on `JobExecution`; `JobOutcome` is unchanged.
- `@ultimat3/testing`: `jobDriverConformance` holds a driver to the expiry, debounce and compensation rules. A custom driver with the old behaviour goes red.
- `@ultimat3/time`: a cron day field that begins with `*` and a restriction in the other must both match, as in Vixie cron. `0 9 */2 * 1-5` no longer runs on weekends; `0 9 1-31/2 * 1-5` keeps the old days.
