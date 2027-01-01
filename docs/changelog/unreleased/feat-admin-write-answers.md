### Added

- `@ultimat3/admin`: `AdminAction.savesAsItGoes` is for an action whose work must stand when it throws: one that writes as another tenant, goes through a list of which some refuse, or asks for a second person's approval. No transaction is opened around its handler, and the trail has `started` before it begins, then `allowed` or `failed` ([What an action saves, and when](https://github.com/developerz-ai/ultimate/wiki/Admin-Dashboard#what-an-action-saves-and-when)).
- `@ultimat3/admin`: `/admin/audit` and a row's history show why each entry came out as it did and which request it belongs to. A call that started and never ended says so, and `?unfinished=1` lists those. `AuditQuery` has `requestId` and `unfinished`.
- `@ultimat3/admin`: `AdminAction.landing({ id, output })` names where an action goes when it is done, and where its form's Cancel leads: an address of the admin, such as one of your `pages:`. Without it, the row or the home, as before ([Admin dashboard](https://github.com/developerz-ai/ultimate/wiki/Admin-Dashboard)).
- `@ultimat3/schema`: `holdsSensitive(node)` says whether a schema node, or anything under it, is `.sensitive()`.

### Changed

- `@ultimat3/db`: with row security on, a transaction opened for another tenant inside one that is open is refused with `X_DB_TENANT_CHANGED`. Its inserts were refused by Postgres and its updates matched no row, silently. Without row security it runs as before and logs `db.transaction.tenant_changed` once; 34.0.0 refuses it ([Upgrading](https://github.com/developerz-ai/ultimate/wiki/Upgrading)).
- `@ultimat3/admin`: an action's input that is `.sensitive()`, or named like a credential, is a password box.
- `@ultimat3/admin`: `x_admin_audit` gets a nullable `start_id` and two indexes. Migrate before the new pods start.

### Fixed

- `@ultimat3/admin`: a 4xx that an action, or a generated create, edit or delete, throws is shown on the form it came from, in the admin's frame, with its words and what was typed. It was the bare error page with a code and a request id. A program still reads the problem document, and a fault is still the error page.
- `@ultimat3/admin`: a batch tells what each row was refused with, on the page and to an agent, where both read "action failed". A row whose handler broke is logged and reported; nothing said it.
- `@ultimat3/admin`: when the entry of a failed write cannot be written, the write's own error is still the answer. The log's error stood in its place, and with it went the code an approval needs.

### Security

- `@ultimat3/admin`: a refused action form no longer writes a `.sensitive()` input back into the page.
