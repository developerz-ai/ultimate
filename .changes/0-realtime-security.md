### Security

- `@ultimat3/realtime`: every value that becomes part of a bus subject is encoded, and a channel topic over 2,048 characters is refused (`X_TOPIC_FORBIDDEN`), so one page's parameters cannot interrupt live updates for others.
