### Fixed

- `@ultimat3/ai`: `generate()` books an answer that was cut, and every failed attempt of a retried call, to the budget.
- `@ultimat3/ai`: a host that cannot be reached, does not resolve, fails its TLS handshake or goes silent falls over to the next model; a certificate that does not match does not.
- `@ultimat3/ai`: an error sent inside an answer is read by its status: 402 is asked once, 429 falls over as rate limited.
- `@ultimat3/ai`: a stream ends at the provider's end marker, not when the socket closes.
- `@ultimat3/ai`: a code fence inside a JSON string no longer refuses a structured answer, and an answer declared as a string is kept whole.
- `@ultimat3/ai`: a cache read that fails is a logged miss, and an empty answer is not cached.
- `@ultimat3/mcp`: a failing tool, resource or prompt logs its cause and reports to the error monitor.
- `@ultimat3/mcp`: a caller that hangs up is logged as `X_ABORTED` at info, for tools and resources; it read as an uncoded failure at error.
