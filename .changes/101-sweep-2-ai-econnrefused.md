### Fixed

- `@ultimat3/ai`: a provider whose connection is refused is now retried, and a declared fallback model is tried. Bun's `fetch` reports a refused connection as `ECONNREFUSED`, which neither the gateway's retryable set nor the fallback classes held: both listed only `ConnectionRefused`, a name `fetch` never throws. `transport-codes.test.ts` checks the real code from a real socket.
