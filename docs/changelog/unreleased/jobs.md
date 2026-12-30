### Highlights

- A job can send thousands of others and go on when the last of them has ended: `await jobBatch('mails', sendInvoice, inputs)` is one line of its body, and it survives a crash.

### Added

- `@ultimat3/jobs`: `jobBatch(name, child, inputs, { onFailure?, timeout? })` sends one job per input, parks the run without holding a worker, and answers how many completed, failed or were cancelled, with the first 50 failures by name. `onFailure` is called at the first look that finds one failed, while the others go on: once, and again only when the worker dies before that call is on record, so write it to be repeated. The list of jobs is on record before the first is sent: a crash forgets none, and sends none twice but for [two rare cases](https://github.com/developerz-ai/ultimate/wiki/Jobs-And-Workflows#a-batch-of-jobs--jobbatch). On Postgres, Redis and memory: [Jobs](https://github.com/developerz-ai/ultimate/wiki/Jobs-And-Workflows#a-batch-of-jobs--jobbatch).
- `@ultimat3/jobs`: `JobDriver.tally(ids)`, optional: what became of a set of jobs, in one call. A driver of your own needs it for `jobBatch`. `JobDriver.holderIds(requests)`, optional: the job already queued under each key, so that a batch does not send it again after a crash. `JobDriver.behind(name, ids)`, optional: which jobs wait behind a run that is being undone.
- `@ultimat3/mail`: `blocks.link(key, href)`, an underlined text link for the way out beside the button, with its dark colour and its line in the text part: [Mail](https://github.com/developerz-ai/ultimate/wiki/Mail).

### Changed

- `@ultimat3/jobs`: an `onSettled` that failed on all three tries is told once more by the scheduler leader, about 90 seconds later, with `redriven: true`. A database gone for a second used to lose the hook for good. The first failure is reported as a `warning`, the last as an `error`. A hook that ran into `onSettledTimeout` is not told again, as before.

### Fixed

- `@ultimat3/notify`: two orgs whose notifier answered the same `key` (`week:52`) were taken for one. The second org's audience was never told on a bulk channel, and a person in both orgs was told once. Each org has its own delivery, inbox row and SMS key now, once every replica runs this release. A run that 33.4 began goes on under its own org, and under the SMS key it had. The migrate step adds `tenant_id` and `tenant_claim_id` to `x_notify_deliveries` and `tenant_id` to `x_notify_inbox`; an app that commits the framework schema dump runs `x db gen` after the upgrade.
- `@ultimat3/notify`: in a digest window with events of two orgs, `if`, `unless` and the preferences were asked about one event and the answer used for both: an event one org had muted took the other org's with it, or was sent. Each org is asked about its own now, with its own `ctx`, which is one more `allowsMany` for each further org in a window.
- `@ultimat3/notify`: for a person with 50,000 notifications the unread page takes 0.1 ms and not 63, and opening the bell 0.2 ms and not 44. The hourly sweeps of the inbox and the delivery ledger delete 5,000 rows at a time: on a large table the first sweep ran into the statement timeout every hour and deleted nothing. The migrate step builds three indexes on `x_notify_inbox` and drops one; writes to that table wait while it does, so build them `concurrently` first if yours is large.
- `@ultimat3/jobs`: `x jobs retry <id> --from-step <step>` on a run that had been undone went on as if the undone steps still stood: an order whose charge was refunded was shipped. Every step that was undone now runs again, whichever step is named.
- `@ultimat3/jobs`: `x jobs retry` of a cancelled run with compensations goes forward again, from the first step the cancel undid, and holds its idempotency key again. It used to end `cancelled` a second time without doing anything.
- `@ultimat3/jobs`: on Postgres, a cancel that landed in the milliseconds in which a waiting run was being claimed was not seen, and the run went on. It is undone now.
- `@ultimat3/jobs`: a job cancelled while it ran, on its last attempt, was reported to the error tracker as a dead letter that never existed. A cancelled attempt is no failure now: it is not in `jobs_total` or `jobs_retried_total`, not reported, and `jobs.settle.cancelled` is its one log line. `JobExecution.outcome` reads as it did, with `cancelled: true` beside it.
- `@ultimat3/jobs`: a run that failed for good and undid its steps was missing from the error tracker when the undo took more than one attempt, or a deploy landed in it. Its failure is reported once now. An unknown `once` step was reported twice when the lease lapsed in that moment.
- `@ultimat3/jobs`: `webhook()` closes the connection to a receiver that keeps sending its answer. The body is never read, and was held until the garbage collector came by.
