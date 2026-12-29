### Fixed

- `@ultimat3/mcp`: `tools/call` refuses arguments nested beyond 256 object or array levels with `X_INPUT_INVALID` before tool lookup. If the framework cannot write a delete preview, the error says so without claiming the tool ran.
