### Added

- `@ultimat3/realtime`: the in-process bus warns once (`fake.realtime.ttl`) when a key of the shared set
  is asked to be kept longer than a NATS presence bucket would keep it. NATS refuses that write since 33.5,
  and a test without NATS saw nothing. It is a log line in development and a `test warning:` line under
  `bun test`; the key is still stored, and production is silent. `new InProcessTransport({ presenceTtlMs })`
  says which presence TTL the bucket would be made for (default 30 s; a bucket keeps at least 60 s).

### Changed

- `@ultimat3/notify`: a digest sends to 16 people at a time, as every other delivery does. It went one
  after another.
- `@ultimat3/realtime`: a presence write on NATS asks for the stream's `max_age` once a second instead of
  once a write. At 1,000 writes a second that about halved the CPU nats-server spent on them. A lowered
  `max_age` is obeyed within a second of the edit, a raised one at once. An event published to a channel
  saves two such calls. Reading a channel position still asks each time.

### Fixed

- `@ultimat3/notify`: a channel that fails no longer keeps the channels after it from being sent. With push
  first and its provider down, no in-app row was written until push recovered, and none at all once the
  attempts ran out. Every channel that is due goes out first, then the attempt fails and the retry sends
  the failed one alone. A channel whose `wait` is not over yet still waits for the retry, and is not sent
  if there is none. One whose `wait` ended before the retry goes out in that attempt; the run was parked
  first, and the failing provider asked once more.
- `@ultimat3/notify`: an address refused for good (a number that is not E.164, an expired push key) no
  longer ends a digest for everybody behind it in the window, nor an audience over 500 at the 500 it was in.
  The run still fails with that error, after the others were told. Nor does an `if`, an `unless` or a
  preference store that throws about one event of a digest: only the address that event is for waits for the
  retry.
- `@ultimat3/notify`: of several failures in one attempt, the run fails with one that a retry follows. A
  delivery another attempt held was never asked for again when the last attempt had failed for somebody
  else, and was lost if the attempt that held it had died.
- `@ultimat3/notify`: a digest event is sent in the language of the run that added it. One person known to
  two orgs by two numbers got both texts in the first org's language; quiet hours that go by `tz` were
  asked with the first org's zone. Events that were in a window before the upgrade keep the old behaviour.
- `@ultimat3/notify`: the hourly sweep of the inbox, the delivery ledger and the digest windows no longer
  stops early when somebody opens a message (or a run claims a delivery) in the middle of a batch. Nothing
  was lost, but a backlog could shrink by 5,000 rows an hour instead of up to a million.
