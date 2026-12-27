### Changed

- For work on the framework itself, no app has these: the repository's scripts refuse what they do not read. A misspelt flag, a word, or a value flag with no value was dropped, and the script answered ok for a run nobody asked for: `schema-dumps --chekc` wrote. Each script takes the flags its own source reads, and `--help` prints its header. `bun run help <word>` finds the script for a job, or the one that raises a code.
- In the framework's repository, `bun run preflight` runs its quick checks in one process and keeps what it type-checked last time.

### Fixed

- In the framework's repository, `bun run preflight ./packages/cli` answered green without looking: only `packages/cli` matched the diff. Both spellings and an absolute path work, and a path that names nothing is refused.
- In the framework's repository, `bun run boundaries --package <typo>` and `vanished-tests.ts --base <typo>` are refused. Both answered ok over nothing.
