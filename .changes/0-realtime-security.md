### Security

- `@ultimat3/realtime`: every value that becomes part of a bus subject is encoded, and a channel topic over 2,048 characters is refused (`X_TOPIC_FORBIDDEN`), so one page's parameters cannot interrupt live updates for others.
- `@ultimat3/realtime`: a tenant id of any length no longer stops the change feed. One past 256 characters is a fixed-size digest in the bus subject, and a change the bus refuses every time is passed over: logged once per table, and every node reads its lists again.
