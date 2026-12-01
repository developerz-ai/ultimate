### Fixed

- The replicator's preflight shows a control character or line separator in a partition name as an escape (`\u000a`), and a backslash as `\\`, wherever it puts a name in prose or in the `--` comment of a fix line. A line break in a foreign partition's name used to end that comment, so pasting the fix as written ran the rest of the name as SQL.
