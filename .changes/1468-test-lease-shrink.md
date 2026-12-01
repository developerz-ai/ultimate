### Changed

- `x test` and `x verify`: a test batch that live memory narrows after its lease was granted gives the rest back, so the machine ledger holds only the workers it runs and a run queued behind it is admitted sooner (#1468). The reservation is rewritten in place, every byte down before it counts, and a live reservation admission cannot read is charged the whole capacity rather than skipped. `defaultWorkers(cpus?, total?, env?, detect?)` (`@ultimat3/cli`) takes an optional reader for its omitted CPU and memory limits.
