### Changed

- `x test` and `x verify`: a test batch that live memory narrows after its lease was granted gives the rest back, so the machine ledger holds only the workers it runs and a run queued behind it is admitted sooner (#1468). `defaultWorkers(cpus?, total?, env?, detect?)` (`@ultimat3/cli`) takes an optional reader for its omitted CPU and memory limits.
