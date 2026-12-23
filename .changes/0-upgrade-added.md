### Added

- `@ultimat3/cli`: `x upgrade --plan --to <version>` reads across several majors: every hop in order, each breaking entry once. A run still moves one major.
- `@ultimat3/cli`: codemods `advisory-overrides`, `ci-alarm-repo`, `ci-dead-plan`, `ci-frozen-install`, `dev-session-secret` and `dockerignore-tests` carry an existing app to what `x new` writes.
- `@ultimat3/cli`: `x doctor` reports a hand-written test sharding wrapper and a hand-written stop script, reads two more spellings of a build before `x verify` and a sign-in wired over `discoverOAuthProvider`, and lists forks of shipped guards that find nothing with the command that deletes them.
