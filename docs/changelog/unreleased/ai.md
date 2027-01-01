### Added

- `@ultimat3/ai`: `AgentChunk`, the schema of what an `agent()` streams, is exported, beside
  `LlmTextChunk`. The typed client's method has `.stream(input)` for an agent too, but its type does
  not say so yet: [how to name it](https://github.com/developerz-ai/ultimate/wiki/Agents#progress-onturn).

### Fixed

- `@ultimat3/action`: a page somebody left no longer keeps its `.stream()` open. A browser keeps such a
  page whole for the back button, and its streams with it: the handler, and the model behind an
  `llm()` or an `agent()`, went on for nobody, and over HTTP/1.1 six of them left the next page no
  connection to load by until the server's idle limit. The typed client now ends a stream
  when the browser puts its page into that cache, and `ctx.signal` aborts on the server. A reader waiting
  for a chunk gets `X_ABORTED` before the page is put away, so what its `catch` shows is what somebody
  coming back sees; one paused between two reads gets it at its next read, on the page that came back.
  Nothing is asked again by itself. A call with an `idempotencyKey` to an action declared
  `idempotent: true` goes on to its end on the server, and the same call under that key is answered with
  its output; on any other action the key changes nothing here, and an `llm()` and an `agent()` are such
  actions. An island that uses `rpc` carries 541 bytes more. Six streams open on
  the page in view still hold its next navigation up over HTTP/1.1, and `clientStream` called by hand
  ends by its `signal` alone:
  [the recipe](https://github.com/developerz-ai/ultimate/wiki/Actions#a-page-that-is-left-ends-its-streams).
- `@ultimat3/ai`: a tool result goes through `configureAi({ redact })` once. It went through twice, so a
  redactor that numbers what it hides gave out a number no message holds.
- `@ultimat3/ai`: `onCheckpoint` no longer fails a run over a tool argument JSON cannot hold, which only
  a provider of your own can hand back. The event carries it as the next request does.
- `@ultimat3/ai`: a run counts every billed call, also when your provider throws one error object for
  two of them. It counted the first alone. And when two runs fail on one object, `meta.billed` and the
  budget of the second no longer include what the first was billed.
- `@ultimat3/mcp`: `mcpClient()` keeps the parameter headers of the tool list asked for last. An older
  list that ended later put its own back, and the next call was refused.
- `@ultimat3/mcp`: a server accepts a tool, prompt or resource whose name begins with U+FEFF over
  HTTP. It dropped that character from the `Mcp-Name` header and refused the call as a mismatch.
