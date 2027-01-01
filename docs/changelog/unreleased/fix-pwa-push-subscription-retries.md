### Fixed

- `@ultimat3/pwa`: a stalled Web Push endpoint no longer blocks other devices in the same batch. Direct `pushToActor` callers can retry only subscriptions still awaiting confirmation, without changing existing call sites.
