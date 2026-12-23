### Security

- `@ultimat3/realtime`: every value that becomes part of a bus subject is encoded, so no tenant id, whatever it holds, can interrupt another tenant's live updates or be taken for one of its changes. It concerns an app whose tenant column is free text and takes its value from somebody the app does not trust; a `uuid()` column, what `x g entity` writes, refuses such an id. A channel topic over 2,048 characters is refused (`X_TOPIC_FORBIDDEN`).
- `@ultimat3/realtime`: a tenant id of any length no longer stops the change feed. One past 256 characters is a fixed-size digest in the bus subject, and a change the bus refuses every time is passed over: logged once per table, and every node reads its lists again.
