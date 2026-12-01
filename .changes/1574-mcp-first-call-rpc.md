### Fixed

- `mcpClient`: a fresh client whose first call names a tool the server lacks now gets `failure: 'rpc'` with `rpcCode: -32602`, the same answer a client with a settled era gets, instead of `malformed`. The client tells the two apart by asking `server/discover`, which every modern server answers, before it tries the legacy handshake (#1574).
