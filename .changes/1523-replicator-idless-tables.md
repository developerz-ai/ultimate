### Fixed

- The `replicator` role no longer lists a table whose entity has no `id` column (a composite-keyed catalog, say). Its first replicated change ended the stream with `X_REPLICATION_PROTOCOL`, and since that change was never confirmed every restart read it again, so the role never answered `/readyz` 200. A live change is addressed by its row's `id`, so such a table was never one the feed could carry.
- `x drill roll-before-migrate` records what an unready role's `/readyz` answered (`evidence.rollout.roles[].readyz`), and `serves-after-migrate` names that role's failing checks and its last coded log line instead of only "never ready".
