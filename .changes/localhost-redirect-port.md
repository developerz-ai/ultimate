### Fixed

- `authorizationServer` and `mcpAuthorizationServer` accept an `http://localhost` `redirect_uri` on any port when the client registered `http://localhost` with the same path and query on another port or none, as they do for `127.0.0.1` and `[::1]`: the MCP authorization spec allows `localhost` redirects and native MCP clients register them. The host never changes (a `localhost` request does not match a `127.0.0.1` registration, nor the reverse), `https://localhost` still matches byte for byte, and the token exchange still names the exact URI the code was issued for.
