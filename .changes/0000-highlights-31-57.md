### Highlights

- **Fewer statements per write:** a filtered write of an entity with an app-only rule judges that rule only when its patch sets a column the rule reads, so such a write by primary key that sets none is one statement (a non-keyed `updateWhereReturning` still counts its rows); and `holdKey` / `holdKeys` take a transaction-scoped lock in the caller's transaction with no savepoint.
- **Safer sign-in links and push:** a purpose keyed by more than the address names it with `addressOf`, and with `signIn: true` it is a sign-in door whose digest binds that it signs in; a push endpoint stays with the actor who saved it (`X_PWA_PUSH_ENDPOINT_HELD`).
- **The replicator boots over a partitioned entity table** already in its publication.
- **New seams:** `canActor` for a permission clause that reads only the actor, `findUsersByIds` (one statement on `postgresAuthAdapter`), `ConfirmDialog` `formId` and `reload`, and a modal route's `modalReserve`.
- **Proof tooling:** the free functions `deliverPush(session, …)` and `grantPermissions(session, …)` in the e2e browser, and `x dev`'s N+1 ledger no longer counts a transaction's framing.
