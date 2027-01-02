### Added

- `@ultimat3/admin`: `AdminAction.savesAsItGoes` is for an action whose work must stand when it throws: one that writes as another tenant, goes through a list of which some refuse, or asks for a second person's approval. No transaction is opened around its handler, and the trail has its start before it begins (`AuditEntry.started`), then its end, `allowed` or `failed` ([What an action saves, and when](https://github.com/developerz-ai/ultimate/wiki/Admin-Dashboard#what-an-action-saves-and-when)).
- `@ultimat3/admin`: `/admin/audit` and a row's history show why each entry came out as it did and which request it belongs to. A call that started and never ended says so, and `?unfinished=1` lists those. `AuditQuery` has `requestId` and `unfinished`.
- `@ultimat3/admin`: `AdminAction.landing({ id, output })` names where an action goes when it is done, and where its form's Cancel leads: an address of the admin, such as one of your `pages:`. Without it, the row or the home, as before ([Admin dashboard](https://github.com/developerz-ai/ultimate/wiki/Admin-Dashboard)).
- `@ultimat3/admin`: `auditPageHref(path, request)` builds the address of any slice of the trail, one call's entries (`requestId`) and those never ended (`unfinished`) included.
- `@ultimat3/schema`: `holdsSensitive(node)` says whether a schema node, or anything under it, is `.sensitive()`.

### Changed

- `@ultimat3/admin`: a text input of an action that is `.sensitive()`, or named like a credential, is a password box.
- `@ultimat3/admin`: `x_admin_audit` gets two nullable columns and three indexes, each built `concurrently` once the table is past 8 MB. Migrate before the new pods start.

### Deprecated

- `@ultimat3/db`: a transaction opened for another tenant inside one that is open. It runs as before, and `db.transaction.tenant_changed` says so once for each place: at `error` with row security on, where its inserts are refused by Postgres and its updates match no row, and at `warn` without. 34.0.0 refuses it with `X_DB_TENANT_CHANGED` ([Upgrading](https://github.com/developerz-ai/ultimate/wiki/Upgrading)).

### Fixed

- `@ultimat3/admin`: a 4xx that an action, or a generated create, edit or delete, throws is shown on the form it came from, in the admin's frame, with its words and what was typed; for a delete, which has no such form, with a link back to the row. It was the bare error page with a code and a request id. A program still reads the problem document, and a fault is still the error page.
- `@ultimat3/admin`: a batch tells what each row was refused with, on the page and to an agent, where both read "action failed". A row whose handler broke is logged and reported; nothing said it.
- `@ultimat3/admin`: a destructive batch over every matching row, whose action takes input, opens its form with nothing marked wrong, and asks for the input once. It opened with errors on boxes nobody had filled, and asked for a secret a second time.
- `@ultimat3/admin`: the prompt in the console's search box fits it in Spanish, Portuguese and Romanian, where it was cut in the middle of a word. The form of an app-wide action no longer says that it runs once, for the whole app.
- `@ultimat3/admin`: `postgresAuditLog({ client })` with a pool of its own joins the transaction open on that pool, its own `atomic` included. It sent the entry on another connection, so a write that was undone left its `allowed` entry behind. The log without a `client` always joined.
- `@ultimat3/admin`: when the entry of a failed write cannot be written, the write's own error is still the answer. The log's error stood in its place, and with it went the code an approval needs.

### Security

- `@ultimat3/admin`: an edit that lost a race asks again whether the operator may change the row, on the row the other save left, before it draws that row in the form. One that was moved out of reach is refused, and one that is gone is missing.
- `@ultimat3/admin`: a refused action form no longer writes a secret input back into the page: one that is `.sensitive()`, or named like a credential, at any depth of it or in the JSON that was typed. JSON is written back as it was read, and what was typed as JSON and is none is not.
