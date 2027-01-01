### Added

- `@ultimat3/mcp`: `defineAppMcp({ notFound: 'result' })` answers a mistyped tenant, resource or action with a result the model sees, `X_MCP_TOOL_UNKNOWN`, naming the nearest this caller can reach. A hidden name and an absent one read the same. Default `'error'`, the `-32601` of before ([MCP](https://github.com/developerz-ai/ultimate/wiki/MCP-And-AI)).
- `@ultimat3/mcp`: `split.commitParams` names the params a commit still needs, so `commit_with` and `retry_with` on a `'meta-split'` surface hold the whole call and not only the consent flags. `retry_with` leaves `params` out where they are over 2,048 bytes or hold a credential's name; its `fix` then says what to add to your own.
- `@ultimat3/mcp`: `describe_resource({ resources, actions })` answers the schemas of those actions alone. `tools/list` grows by about 110 bytes on a meta surface.
- `@ultimat3/mcp`: `defineAppMcp({ toolsListTtlMs })` says how long a client may keep your `tools/list`. Default 0, as before.
- `@ultimat3/mcp`: `mcpTools({ listMaxBytes })` and `mcpClient({ listMaxBytes })` cap a remote server's tool list over all its pages: 16 MiB by default, what one page alone could be, or `maxBytes` where you set that higher. Past it: `McpRemoteListTooLargeError`, an `McpRemoteRefusedError` (`X_MCP_REMOTE_REFUSED`).
- `@ultimat3/auth`: `deleteEndedApiKeys(auth, { before, limit? })` deletes revoked and expired API keys, one batch a call. Nothing calls it for you. An adapter of your own may add `deleteEndedApiKeys(before, limit)`; `authAdapterConformance` holds one that has it ([Auth](https://github.com/developerz-ai/ultimate/wiki/Auth)).
- `@ultimat3/realtime`: `deviceSocket({ finishExpiredMs })` keeps a socket whose grant ended open for the answers to requests it already holds, and for nothing else, until the last of them or the deadline. Default 0: closed at once, as before ([Realtime](https://github.com/developerz-ai/ultimate/wiki/Realtime)).
- `@ultimat3/core`: `sseFrameReader(maxChars)` reads server-sent events in time linear in their size, and stops at an event over the cap.

### Changed

- `@ultimat3/mcp`: a `docs({ q })` whose best match is over 16,000 characters answers the headings that match and the calls that read the rest, not the whole document. A word of the body counts less in a document of more than 400 different words, so a long reference no longer wins every search. `docs({ uri })` still reads a document whole.

### Fixed

- `@ultimat3/mcp`: `docs({ uri })` reads the heading an `#anchor` names, as an error's `docs` link gives it. It answered "No doc at that URI". A `q` that is an error code answers that code's heading.
- `@ultimat3/auth`: ChatGPT's client metadata document is accepted. It prefers `private_key_jwt` and also lists `none`; only the preference was read. A document with `none` in `token_endpoint_auth_methods_supported` is a public client, with PKCE. One without is refused, and the refusal names the method ([Auth](https://github.com/developerz-ai/ultimate/wiki/Auth)).
- `@ultimat3/cli`: `x dev` applies `outbound.proxy` and `outbound.direct`, as the container does. Leave the variable behind them unset on a machine that cannot reach the proxy ([Outbound HTTP](https://github.com/developerz-ai/ultimate/wiki/Outbound-HTTP)).
- `@ultimat3/mcp`: `read_resource` spends the `read` allowance (120 a minute), not the `write` one (20).
- `@ultimat3/mcp`: under `errorAudience: 'caller'`, a 429 tells the agent to wait and repeat the call, and a 413 to send less. Both told it to change the server's configuration.
- `@ultimat3/mcp`: a `delete_resource` preview whose call had `confirmed_by_user: false` inside `params` gives a `commit_with` that commits. The nested `false` is read first, so the call it gave was refused.
- `@ultimat3/realtime`: a device's frames and the requests for it stop when its grant's `expiresAt` passes. They ran under the ended grant until the next beat saw it, and a frame queued behind a slow `onFrame` even after. Such a frame is answered `X_SOCKET_UNAUTHENTICATED`, and the socket closes: at once, or with `finishExpiredMs` once it owes no answer. An answer that arrives after `expiresAt` is handed over only within `finishExpiredMs`.

### Security

- `@ultimat3/auth`: a token request with a `client_assertion` is `invalid_client`. Nothing here verifies one, and it was passed over: a client whose document lists only `private_key_jwt` was served as a public one, its assertion unread.
- `@ultimat3/mcp`: a hostile remote MCP server could make a client hold an endless tool list, a page at a time, or spend seconds of CPU on one unfinished event of its stream. Both stop at a cap now, and the stream is read in linear time.
