### Highlights

- **An agent can wait days for an answer.** Give it a tool with `defer: true` and no `execute`: the run ends when the
  model calls it, you store the handle, and `.continue(input, { transcript, toolResults })` answers the call when the
  person or the webhook does. Nothing runs in between, and no other call of that turn runs twice.
  [A tool answered later](https://github.com/developerz-ai/ultimate/wiki/Agents#a-tool-answered-later-defer)

### Added

- `@ultimat3/ai`: `inProcessTool({ defer: true })`, `parkedOf(error)` and the error code `X_AGENT_PARKED`. The handle is
  signed: an answer to a call it does not wait for is refused before a provider is asked.
- `@ultimat3/ai`: `onCheckpoint` is handed `appended`, the messages the turn added, redacted as the model reads them.
  Show a run while it goes, or keep each turn, without comparing two transcripts.
  [Checkpoints](https://github.com/developerz-ai/ultimate/wiki/Agents#checkpoints-oncheckpoint)
- `@ultimat3/ai`: `usage.unreported` names the cache counters a provider did not report. A `0` used to mean both "no hit"
  and "not said".

### Fixed

- `@ultimat3/mcp`, `@ultimat3/ai`: a 503 your app refuses with on purpose (`routineRefusal`) is a `warn` line
  when an MCP client or an agent asks, as it is over HTTP. The error monitor still gets the MCP one.
  [A refusal on purpose](https://github.com/developerz-ai/ultimate/wiki/Actions#a-refusal-on-purpose-routinerefusal)
- `@ultimat3/ai`: a structured answer cut at `maxTokens` while it streamed from the Anthropic API is `X_LLM_TRUNCATED`,
  and a refusal in the same place is `X_LLM_REFUSED`. Both could be reported as the provider being unavailable, which a
  job retries and pays for again.
- `@ultimat3/ai`: an answer the provider ended because it broke its schema (`schema_enforcement_failed`, newer
  Anthropic models) is asked for once more. A second one is `X_AI_PROVIDER_UNEXPECTED` with the schema as its fix; it was
  `X_LLM_TRUNCATED`, telling you to double a ceiling the answer never reached. A job ends there, as it did.
- `@ultimat3/ai`: `X_LLM_TRUNCATED` says when the context window was full. Raising `maxTokens` does not help there.
- `@ultimat3/ai`: an agent's running total counts a call that was billed and then failed when the run went on past it.
  `onTurn`, the stored handle and `costPerRun` were short by it.
- `@ultimat3/ai`: a run's cost stays what its models charged after a fallback answered a turn. `onCheckpoint` priced the
  whole run at the fallback's rate, and a continued run priced it all at its own model's, so `costPerRun` could admit a
  turn the run had no money for. Handles you stored before this release go on as they were.
- `@ultimat3/ai`: a stream hands over its `tool-call` chunks just before `done`, once the whole turn was read. A lost
  connection, a refusal, an answer cut at `maxTokens` or one the API takes back hands over none; `done` still lists the
  calls that arrived.
- `@ultimat3/ai`: an agent run can be continued after its model called a tool that does not exist, or wrote a number JSON
  has no spelling for. `.continue()` refused the handle; those you stored for the first reason are now accepted.
- `@ultimat3/ai`: a run's cost is rounded up once. A call that was billed and then failed was rounded by itself, so two
  calls of a quarter of a cent read as two cents.
- `@ultimat3/mcp`: `mcpTools()` and `mcpClient()` reach a server that speaks only the 2026-07-28 revision. They left out a
  field the revision requires, and such a server refused every call.
- `@ultimat3/mcp`: a remote tool that marks parameters with `x-mcp-header` can be called. Its values were not sent as
  headers, so the server refused. With your own `mcpClient()`, call `listTools()` first.
  [Consuming another server](https://github.com/developerz-ai/ultimate/wiki/MCP-And-AI#consuming-another-server-mcptools)
- `@ultimat3/mcp`: a remote tool that answers with a file or a link hands the model the text or the address. It read
  `[resource content]`.
- `@ultimat3/mcp`: a lost listener, a cancellation a remote server never got and a dropped recipe link are logged outside
  a request too, at boot or from a script. There the warning was lost.
- `@ultimat3/mcp`: a tool's `resource` block is sent as the `resource_link` the protocol has, and as plain text to a
  client of the 2025-03-26 revision, which has none. Clients that check a result refused the whole answer.
