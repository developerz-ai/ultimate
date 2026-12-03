### Highlights

- A native MCP client that registers `http://localhost/callback` signs in on whatever port it binds: the authorization server matches an `http://localhost` `redirect_uri` on any port, as it does for `127.0.0.1` and `[::1]`.
