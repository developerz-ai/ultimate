### Highlights

- A native client that binds an ephemeral port signs in: the authorization server matches an `http://127.0.0.1` or `http://[::1]` `redirect_uri` on any port (RFC 8252 §7.3).
- Realtime reconnect timers bound invalid and oversized delays instead of firing at once.
- UI component catalogs keep source descriptions and prop types, rendered as text.
