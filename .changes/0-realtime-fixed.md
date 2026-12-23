### Fixed

- `@ultimat3/realtime`: one NATS client keeps one socket. A dial that lands after it was given up on is closed, and the reconnect backoff no longer restarts on a connection that dropped at once.
- `@ultimat3/realtime`: a change lost on the replicator's own bus connection is repaired without waiting for the next write.
- `@ultimat3/realtime`: a presence read cut short is refused with `X_TRANSPORT_UNAVAILABLE`, never answered as the whole room, so a network drop announces no false `leave`.
- `@ultimat3/realtime`: a failure answered "see the node log" is now in the node log, once per cause, with its code.
- `@ultimat3/realtime`: when the browser closes a page's local database (a sign-out in another tab, site data cleared), the page goes on in memory with one warning.
- `@ultimat3/cli`: an app's synchronous actor resolver runs inside the request context on the live socket, so a signed-in socket stays signed in.
- `@ultimat3/realtime`: a row larger than the bus accepts no longer stops live updates for every tenant. It is sent without its largest values, and each node reads the affected rows again.
- `@ultimat3/realtime`: a page whose session the sync node refuses gets `failed` with `X_SOCKET_UNAUTHENTICATED` on its live reads, instead of a skeleton for ever.
- `@ultimat3/realtime`: with no NATS, two subscriptions that share a handler are two, and one added during a delivery does not hear that message.
