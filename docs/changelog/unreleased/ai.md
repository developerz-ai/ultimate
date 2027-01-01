### Added

- `@ultimat3/ai`: `AgentChunk`, the schema of what an `agent()` streams, is exported, beside
  `LlmTextChunk`. The typed client's method has `.stream(input)` for an agent too, but its type does
  not say so yet: [how to name it](https://github.com/developerz-ai/ultimate/wiki/Agents#progress-onturn).

### Fixed

- `@ultimat3/action`: a page somebody left no longer keeps its `.stream()` open. A browser keeps such a
  page whole for the back button, and its streams with it: the handler, and the model behind an
  `llm()` or an `agent()`, went on for nobody, and over HTTP/1.1 six of them left the next page no
  connection to load by until the server's idle limit. The typed client now ends the stream as the
  page is put away, so `ctx.signal` aborts on the server. The reader gets `X_ABORTED` before that, and
  what its `catch` shows is what the page says when somebody comes back; nothing is asked again by
  itself. Called with an `idempotencyKey`, the run goes on to its end, and the same call under that key
  is answered with its output. An island that uses `rpc` carries 559 bytes more. Six streams open on
  the page in view still hold its next navigation up over HTTP/1.1, and `clientStream` called by hand
  ends by its `signal` alone:
  [the recipe](https://github.com/developerz-ai/ultimate/wiki/Actions#a-page-that-is-left-ends-its-streams).
- `@ultimat3/ai`: a tool result goes through `configureAi({ redact })` once. It went through twice, so a
  redactor that numbers what it hides gave out a number no message holds.
- `@ultimat3/ai`: `onCheckpoint` no longer fails a run over a tool argument JSON cannot hold, which only
  a provider of your own can hand back. The event carries it as the next request does.
- `@ultimat3/ai`: a run counts every billed call, also when your provider throws one error object for
  two of them. It counted the first alone.
- `@ultimat3/mcp`: `mcpClient()` keeps the parameter headers of the tool list asked for last. An older
  list that ended later put its own back, and the next call was refused.
- `@ultimat3/mcp`: a server accepts a tool, prompt or resource whose name begins with U+FEFF over
  HTTP. It dropped that character from the `Mcp-Name` header and refused the call as a mismatch.
