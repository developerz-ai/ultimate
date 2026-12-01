### Added

- `canActor(permission, ({ actor, ctx }) => …)` (`@ultimat3/policy`): a permission clause whose predicate reads only the actor and ctx, with no `input` or `row` in its type, so the before-input gate (`decideBeforeInput`, the 403 before the 400) runs it and its exact `denied(reason, code)` is the answer for every input (#1451). Kind, label, null-actor `X_UNAUTHENTICATED` and combinator semantics are `can()`'s; a predicate that throws before input leaves the clause to the full evaluation. [Policies and authz](https://github.com/developerz-ai/ultimate/wiki/Policies-And-Authz).
