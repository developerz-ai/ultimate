### Changed

- `@ultimat3/admin`: a batch over its `batch.threshold` is queued as before, and each chunk now names the operator's `facts` without their values. **A rule that reads one of them is refused (`X_ADMIN_DENIED`), where the worker used to answer `undefined` for it.** If the rule, or a resource's `rows` scope, read a fact to admit the batch, the batch is refused in the request and nothing is queued; if it reads one of a row only, that row is refused on the worker, audited as a denial, and a chunk whose rows were all refused is a failed job with the code and the fix. A handler that reads one fails its row. An operator with a fact under a symbol cannot queue one, since a symbol has no name to send. A batch whose rules read no fact runs as it did, and so does a chunk queued before the upgrade.
  - To find yours: search for `threshold:` in your admin actions, then for `actorFact(` and `.facts` in the policy, the `rows` scope and the handler of each. Declare `batch: true` on such an action (up to 200 rows run in the request), or raise its threshold. A service that reads a fact while it is built still gets `undefined` when the chunk starts; the worker logs `admin.batch.fact_withheld` with the fact's name.

### Fixed

- `@ultimat3/admin`: a policy that reads `actorFact()` decides in the admin as it does on the app's own routes, over admin MCP too. The admin's actor carried no facts. `AdminActor` declares `facts`, and an audit draft never holds them, so an `AuditLog` of your own may go on storing `draft.actor` whole.
- `@ultimat3/admin`: a queued batch whose audit log could not write an entry stops at that row and ends as a failed job with the log's own error, and `admin.batch.entry_lost` names the row. It used to run the rows that were left and end as completed.
