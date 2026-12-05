### Fixed

- `x verify`'s `X_VERIFY_STEP_TIMEOUT` names the step, never a test file, in `at`: files whose `bun test --parallel` workers the gate stopped are `meta.inFlight[].interrupted`, and a worker that crashed on its own before the deadline keeps bun's `worker crashed: SIGKILL` line instead of being relabelled as the gate's stop.
