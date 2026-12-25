# Unreleased

### Highlights

- **What 33.x warned about is now refused.** Go to 33.3 first and follow every `test warning` and gate warning it prints. With none left, what remains is one job type and the three production rules below.
- **Two switches buy time while you upgrade:** `ULTIMATE_TEST_PROOF=warn` for four of the test rules, `setMemoryParity('warn')` for the memory driver. No other rule has one.
- **Three rules also act in production:** object metadata s3 cannot carry, text cut inside an emoji, and a mail recipient that is not one address.
- `x verify` is red on a focused test, an empty test file, a run that ended early and an eval nothing scores.

### Changed

- **BREAKING — (#1) `@ultimat3/storage`: a put whose `metadata` s3 cannot carry is refused on every disk.** `put()` and `putStream()` on the local and the memory disk answer `X_INVARIANT` for a name that is no header token or a value outside printable ASCII, as s3 does. They kept it and warned, `fake.storage.metadata`.
- **BREAKING — (#2) `@ultimat3/entity`: `text()` and `url()` refuse half an emoji.** A string cut inside a surrogate pair by `slice()` is `X_INVARIANT_VIOLATED`, in production too. It was stored with U+FFFD in its place and logged once, `entity.text.half_character`. A filter given such a string matches no row, and a range by it is refused.
- **BREAKING — (#3) `@ultimat3/entity`: the memory driver answers as Postgres does by default.** A duplicate under a partial unique index, a delete its children refuse or follow, and a statement after a caught failure behave as they do in production. `setMemoryParity('warn')` in the test preload is the 33.x answer.
- **BREAKING — (#4) `@ultimat3/jobs`: a cancelled run that owed an undo ends with the outcome `cancelled`.** `JobOutcome` gains that member, and `JobExecution.cancelled` is gone. The attempt reported `interrupted` with `cancelled: true` beside it.
- **BREAKING — (#5) `@ultimat3/ai`: an eval fails when a case its baseline records did not run.** `X_EVAL_THRESHOLD` names it, `hard not run ← 0.80`; it was a warning, `eval.cases_missing`. `Regression.score` is absent for such a case.
- **BREAKING — (#6) `@ultimat3/mail`: a recipient that is not one mailbox is refused at `send()`.** An empty string, a name with no `@`, or two addresses in one string are `X_MAIL_ADDRESS_INVALID` with `meta.reason: 'no-mailbox'`, on every driver and in the queue schema. The mail server refused it later and the job dead-lettered. `replyTo` and the SMTP sender (`MAIL_FROM`) meet the same rule.
- **BREAKING — (#7) `@ultimat3/testing`: a network mock and an allowed host end with the test that made them.** One made in `beforeAll` ends with its file, and a preload's is every file's. A call that leaned on an earlier test's is `X_TEST_NETWORK_SEALED`; it was a warning.
- **BREAKING — (#8) `@ultimat3/testing`: `requestLog()` holds the calls of its own file only.** It answered an earlier file's too, and warned.
- **BREAKING — (#9) `@ultimat3/testing`: an `e2eTest` fails when its page threw an uncaught error.** `X_E2E_CONSOLE_ERRORS` quotes each. It passed with a warning. A test that reads `consoleMessages(page)` has judged the page and passes.
- **BREAKING — (#10) `@ultimat3/testing`: an `evalTest` that judged nothing fails.** No cases, a threshold that is not a number, or a score that is not one. `ULTIMATE_TEST_PROOF=warn` is the 33.x answer.
- **BREAKING — (#11) `@ultimat3/testing`: `toEmitSteps` fails on a step name a worker refuses,** one taken twice or reserved. `ULTIMATE_TEST_PROOF=warn` is the 33.x answer.
- **BREAKING — (#12) `@ultimat3/testing`: a conformance suite fails on the rules 33.2 and 33.3 added.** `jobDriverConformance`, `storageDriverConformance` and `stepStoreConformance`; they were one warning each. `ULTIMATE_TEST_PROOF=warn` is the 33.x answer.
- **BREAKING — (#13) `@ultimat3/cli`: a test run that ended before it finished is red.** A `process.exit(0)` in a test, or a file bun never loaded, is `X_TEST_FAILED` in every suite of `x verify` and in `x test`. `ULTIMATE_TEST_PROOF=warn` is the 33.x answer.
- **BREAKING — (#14) `@ultimat3/cli`: a test file focused with `.only` is red** in `x verify` and `x test`: `X_TEST_FAILED` names it. It was a warning.
- **BREAKING — (#15) `@ultimat3/cli`: a test file that registers no test is red** in `x verify` and `x test`: `X_TEST_FAILED` names it. It was a warning. One whose tests sit behind a `describe.skipIf` that held is reported as skipped.
- **BREAKING — (#16) `@ultimat3/cli`: a file that skipped every test it holds counts as one skip.** It was counted nowhere. `skipCeiling` now sees it, and `x test` over nothing but such files exits 1.
- **BREAKING — (#17) `@ultimat3/cli`: an app that declares an eval and has no `*.eval.test.ts` fails the `eval` step.** `X_TEST_FAILED` per eval; it was a warning.
- **BREAKING — (#18) `@ultimat3/cli`: `contract-diff` is red on a break the branch already committed.** The contract is also compared with the merge base, or with the commit before a push, so a removed action beside its regenerated `x.manifest.json` is `X_MANIFEST_BREAKING` everywhere, as it was in a GitHub pull request. It was a warning elsewhere.
- **BREAKING — (#19) `@ultimat3/cli`, `@ultimat3/manifest`: `contract-diff` is red on the five changes 33.3 printed and let pass.** A query whose rows gain or lose an entity row or a date, a member, a type or a date that changed under a record (`t.record`) in a query's rows, one that answers one row instead of a list, an action whose body turns into `{ data, records }` under the same schema, and an `enum` of an input that gains a word another variant of its union may take. `ManifestDiff.deferred` and `ManifestChange.deferred` are gone: they are in `breaking`.
