### Highlights

- **Server code hears channel events:** `subscribeChannelEvents` and `nextChannelEvent` in `@ultimat3/realtime/server` read the events of a channel that declares `events: true`, on the bus the boot installed, from any process, at most once.
- **Recipes are checked against the surface the server serves:** on a `'meta'` or `'meta-split'` surface a step may name a door or an ungrouped tool, and a door step is checked against the resource it names.
- **A docs miss can name the closest recipes:** `docsTool: { miss: 'closest' }` answers with up to three URIs, and an app's own recipe may set `label`.
