### Fixed

- `@ultimat3/realtime`: capture a page's channel position with `captureChannelPosition(declared, params)` from `@ultimat3/realtime/server` before reading its data, then pass it to `useChannel(ref, params, { position, onEvent, onGap })`. An `onGap` handler calling `scheduleRefresh()` repairs changes missed between a page read and its channel join, on visits and refreshes. Shared invalidation works without a subscriber; unchanged joins need no second page read. This is invalidation, not durable event replay or exactly-once delivery.
