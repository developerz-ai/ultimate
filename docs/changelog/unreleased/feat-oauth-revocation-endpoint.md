### Added

- `@ultimat3/mcp`: the handshake of `mcpOAuthClient().begin()` carries `revocationEndpoint`, where the authorization server revokes a token (RFC 7009), so an app can end a grant at the service when a person signs out. Absent when the server's metadata names none or one that is not `https:`; signing in works all the same. It is the server's own word: check its host before you send a token there.
