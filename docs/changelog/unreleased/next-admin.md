### Fixed

- `@ultimat3/mcp`: a call that ended because its caller hung up is raised as that hang-up by a route that rethrows `toolErrorOf(answer)`, a catalog cut short included: HTTP answers 499 and the monitor hears nothing. It was an `X_INTERNAL`, reported as this server's failure.
- `@ultimat3/admin`: a queued batch that stopped because its audit log could not write an entry goes on from that row when the job is retried, and one that a deploy cut short goes on where it was. It ran every row of the chunk again, those with an entry too. Each row is a step of the job, so `x jobs show` lists them.
- `@ultimat3/admin`: an action on a row that could not be read, because its `rows` scope threw or the database did not answer, leaves its `failed` entry on the audit log. A batch counted such a row as failed and named it nowhere.
