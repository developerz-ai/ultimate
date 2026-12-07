### Fixed

- `x db gen --merge-fork` keeps a CHECK constraint one branch redefined (an enum widened) when the newest migration's sidecar, generated on the other branch, still records the old predicate: the stale copy is reported as a fork and the merged sidecar carries the new definition, so the next `x db gen` writes nothing (#1611).
