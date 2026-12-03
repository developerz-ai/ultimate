### Fixed

- `authorizationServer` and `mcpAuthorizationServer` accept an `http://127.0.0.1` or `http://[::1]` `redirect_uri` on any port when the client registered that URI on another port or none (RFC 8252 §7.3), so a native client that binds an ephemeral port is no longer refused. Scheme, host, path and query still match byte for byte, as does every other redirect, `http://localhost` included.
