### Added

- `@ultimat3/realtime/server`: `subscribeChannelEvents(declared, params, handler)` hears a channel's events on the bus the boot installed, from any process — under NATS every node's publish — and resolves once the bus holds the subscription; `nextChannelEvent(declared, params, { timeoutMs, signal?, match? })` waits for one, answering the event, `null` at the deadline, or rejecting with the signal's reason. Same subject and frame as `publishChannelEvent`; at-most-once, so a caller reads again after either answer (#1594).
