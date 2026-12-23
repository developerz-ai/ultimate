### Security

- `@ultimat3/realtime`: a tenant id is encoded before it becomes part of a bus subject. Affected: an app that runs NATS, declares its tenant column as free text (`text()`), and takes tenant ids from somebody it does not trust (a sign-up form, an unchecked sign-in claim). For ordinary tenants nothing changes on the wire (a uuid, a slug or a dotted name of up to 256 characters), so processes on 31.63.3 and 31.63.4 can run side by side during a deploy.
- `@ultimat3/realtime`: a channel topic over 2,048 characters is refused with `X_TOPIC_FORBIDDEN` before it reaches the bus. Affected: server code that passes a visitor's text to `publishChannelEvent` without a length limit.
