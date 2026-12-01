### Fixed

- The framework's own contract suite no longer starts a `tsc` per scaffold shape at once inside one test worker (eight of 1.3 GB, 14 GB at four workers and an OOM-kill inside a 16 GB cap); the shapes compile one at a time, and a generator's first run compiles before its tests run. The contract step peaks at 5 GB at four workers.
