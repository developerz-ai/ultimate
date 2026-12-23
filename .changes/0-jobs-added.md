### Added

- `@ultimat3/jobs`: `NackOptions.unstarted` and `EnqueueRequest.compensates` for custom drivers and workers.
- `@ultimat3/testing`: `crashProof` proves up to 128 kill points a mode; it was 32.
- `@ultimat3/jobs`: a job cancelled while it ran logs `jobs.settle.cancelled` at info.
