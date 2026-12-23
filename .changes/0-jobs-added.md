### Added

- `@ultimat3/jobs`: `NackOptions.unstarted` and `EnqueueRequest.compensates` for custom drivers and workers.
- `@ultimat3/testing`: `crashProof` proves up to 128 kill points a mode; it was 32.
- `@ultimat3/jobs`: a job cancelled while it ran logs `jobs.settle.cancelled` at info.
- `@ultimat3/jobs`: `JobDriver.startStranded` (optional): during a rolling deploy a worker starts, once, what was accepted behind a run that a 33.1 worker ended.
