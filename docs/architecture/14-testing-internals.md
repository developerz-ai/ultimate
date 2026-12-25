# Testing internals

`bun test`. N workers, N real Postgres databases, sealed network. Never mock the database — clone it. Rationale and rejected alternatives: [`../idea/10-testing.md`](../idea/10-testing.md).

## Template DB cloning

`acquireWorkerDatabase` (`packages/testing/src/template-db.ts`), `As of 2026-11`. Workers come from `x test --workers N` or `bun test --parallel=N`; `bun test` has no `--workers`.

| Phase | Mechanism | Constraint |
|---|---|---|
| Lock | `pg_advisory_lock(hashtext(template))`, held through the clone, in the database `postgres` and in the admin database (`template-db-lock.ts`): an advisory lock exists in one database only, and 33.2.0 takes the second alone. The holder is named after 4 s of waiting, in a line on stderr, and after 10 minutes, which end the wait | a clone outside it fails when the next worker's migration keeps a session on the template past Postgres's 5 s wait |
| Build the template | `CREATE DATABASE "ultimate_test_template" TEMPLATE template0`; "already exists" is tolerated | a template can outlive a run |
| Mark | `COMMENT ON DATABASE`: its name, its oid, the server's identity and time (`template-db-mark.ts`, `template-db-claim.ts`) | started only by the acquire that created it; a found one is renewed, never marked. A copy on this server has another oid, one on another server another identity |
| Migrate | the `migrate` callback, on every acquire | unconditional: a template found rather than created may hold an older schema |
| Clone | `DROP DATABASE IF EXISTS "ultimate_test_template_wN" WITH (FORCE)`, then `CREATE DATABASE … TEMPLATE "ultimate_test_template"` | file-level copy, no SQL replay |
| Sweep | a run's first acquire only, after the lock is free: up to 4 marked templates of the same family, unused for 4 hours (`template-db-sweep.ts`). One `DO` statement renames the template and checks mark, sessions and locks again under the database's own lock; then the drop | a `DROP` cannot be undone or conditioned, a rename can: the name is free or in use, never half gone. No `FORCE`, nothing waited for past 1 s of lock |
| No admin URL | no `TEST_DATABASE_URL` or `DATABASE_URL`: a PGlite handle, `pglite://memory/<name>` | `bun test` works with nothing installed |
| Reset between files | none here. `reusableDatabase(open)` is the opt-in: it restores a snapshot on each later acquire | it does not undo DDL a test ran |
| Teardown | `drop()`, or `await using`: `DROP DATABASE IF EXISTS … WITH (FORCE)` | no `--keep-db` flag exists |

## Worker → DB assignment

| Step | Detail |
|---|---|
| Worker identity | `ULTIMATE_TEST_WORKER` first, then `BUN_TEST_WORKER_ID`, then `JEST_WORKER_ID` (`packages/testing/src/template-db.ts`'s `workerId`), read once at module init. **The second key is what carries the pool, `As of 2026-08-27`**: `x test` runs one `bun test --parallel=N` rather than N processes of its own, and Bun numbers each real worker 1..N with that variable. The first key is set only by `x verify`'s coverage run, which spawns its own slices and names each one's database by slot |
| Name | `${template}_w${worker}` (`databaseNameFor`) — deterministic, so a failed run's database is findable by index |
| Connection | the pool for that process is built from a rewritten `DATABASE_URL`; `env.DATABASE_URL` inside a test resolves to the worker's clone |
| Sticky per file | a test file runs entirely on one worker, so one file = one database for its lifetime |
| Cross-worker isolation | absolute. No shared rows, no shared sequences, no shared advisory locks (lock keys are namespaced by worker index) |
| Realtime tests | the replicator and NATS run **in-process** against the worker's clone, so live tests never touch shared infrastructure |
| Leak detection | at teardown, an open transaction or an unreleased advisory lock fails the file with the offending pid and query |

## Determinism

A test that can pass twice and fail the third time is worse than no test — it trains people to ignore red.

| Control | Mechanism | Failure it removes |
|---|---|---|
| **Seeds** | `seed(name)` builds a named fixture graph via entity factories; ids are derived from a hash of `(seedName, entity, index)` | "works on my machine" from random ids landing in a different sort order |
| **Frozen clock** | time starts at a fixed instant; `clock.advance('3d')` moves it, which makes a `step.sleep` due and reaches TTLs and lease expiry. It fires no cron (`As of 2026-11`): the `runJobs` fixture runs no scheduler | tests that fail at midnight, or only in CI's timezone |
| **Seeded RNG** | `Math.random`, `crypto.randomUUID`, and Bun's RNG seeded per file from its path — reproducible, distinct across files | two files generating the same "random" key and colliding |
| **Sealed network** | any egress not explicitly mocked fails with `X_TEST_NETWORK_SEALED`, naming the URL and the fix | a suite that is slow and occasionally red because a third party is |
| **Fixed tz + locale** | `UTC` and `en-US` unless declared otherwise | a DST bug that reproduces only in October ([`10-cross-cutting.md`](./10-cross-cutting.md)) |
| **Ordered concurrency** | job workers run deterministically; `runJobs()` drains the queue synchronously | a job test that depends on scheduler timing |
| **Stable ordering** | queries in tests require a total order, same as production | pagination assertions that pass by accident |

### Why unmocked egress must fail

An unmocked HTTP call is three bugs at once: the test is slow, the test is flaky, and the test is **lying** — it asserts behavior that depends on a system nobody in CI controls. Worse, it hides the interesting case: nobody writes the timeout test, the 500 test, or the malformed-response test, because the happy path "works".

```
X_TEST_NETWORK_SEALED: unmocked request in a test
  cause: POST https://api.stripe.com/v1/charges from apps/web/app/billing/service.ts:41
  fix:   http.mock('POST https://api.stripe.com/v1/charges', { status: 200, body: {...} })
```

The trap is installed at the fetch/socket layer, so it catches SDKs and transitive dependencies, not just direct `fetch` calls. A server the test itself started is not egress — `start()` announces its socket to core, so a request back to that port passes. There is no allowlist API a file can call; the one opt-out is `ULTIMATE_TEST_ALLOW_NET=1` in the environment, reserved for a deliberate live integration, so no test can quietly unseal the network for itself.

## The six test types

Each is a first-class runner with its own fixture shape — not a naming convention over one runner.

| Type | Command | Asserts | Runs against |
|---|---|---|---|
| **unit** | `x test unit` | pure logic: services, money math, policy predicates, matcher predicates | no DB, no I/O |
| **contract** | `x test contract` | an action's input/output schema, its policy denials, and its emitted OpenAPI + MCP tool shape | cloned DB |
| **live** | `x test live` | a live query's initial snapshot, incremental patches on write, reconnect delta, and that a policy-failing row is **never delivered** | cloned DB + in-process replicator + in-process NATS |
| **job** | `x test job` | step-level replay, idempotency dedupe, retry/backoff, concurrency and rate limits, outbox atomicity on rollback | cloned DB + frozen clock |
| **e2e** | `x test e2e` | real browser against the built output: render-mode behavior, streaming holes filling, hydration timing, SW install + offline fallback, version-skew reload | built app + cloned DB |
| **eval** | `x test eval` | prompt quality vs. a baseline: exact, schema, rubric (judge), or regression tolerance | pinned models, recorded fixtures |

### The eval step, in detail

Two rules, both inside one step of `x verify`:

| Rule | Shape | Fails with |
|---|---|---|
| Coverage | every registered prompt is named by a `defineEval` | `X_EVAL_MISSING` |
| Regression | the run mean and every case, against the committed baseline | `X_EVAL_THRESHOLD` |

Coverage is read from the app's own registries, never from filenames, so renaming a file cannot
un-gate a prompt. It is why the eval step **applies with no eval suite at all**: an app whose only
prompt has no eval would otherwise skip the step and report a green gate over untested code.

The regression rule gates on the **drop**, not the absolute score. An absolute floor fails every
eval at once the day a provider ships a slightly different model, which teaches everyone to lower
thresholds until they measure nothing. `tolerance` is how far a score may fall; the run mean *and*
each case are compared, because a mean that holds while one case collapses is the regression an
eval exists to catch.

| Situation | Outcome |
|---|---|
| never recorded | `X_EVAL_BASELINE_MISSING` — gating on nothing is not passing |
| corrupt baseline | `X_EVAL_BASELINE_INVALID` — never read as "absent, so pass" |
| accepting new numbers | `ULTIMATE_EVAL_RECORD=1 x test eval`, then commit the diff |
| recording during `x verify` | `X_EVAL_RECORDING`, and the suite does not run — recording passes by definition and would overwrite the committed baselines mid-gate |

```ts
// contract test — generated as a scaffold with the action
import { type Action, t } from '@ultimat3/action';
import { testActor } from '@ultimat3/policy';
import { contractTest, expect } from '@ultimat3/testing';

const PostView = t.object({ id: t.uuid, orgId: t.uuid, title: t.string });
const PublishPostInput = t.object({ postId: t.uuid });
declare const publishPost: Action<typeof PublishPostInput, typeof PostView>;
declare const postId: string;

// Named here because this file does not boot the app; at boot `defineApi` stamps the same name.
const target = publishPost.named('publishPost');

// Holds the grant, wrong org: a denial here is the policy deciding, not the permission check.
const outsider = testActor('outsider', {
  orgId: '00000000-0000-4000-8000-000000000009',
  permissions: ['post:publish'],
}).actor;

contractTest('publishPost denies a foreign org', async () => {
  const denied = await target.as(outsider, { postId }).catch((error: unknown) => error);
  expect(denied).toBeUltimateError('X_FORBIDDEN');
});
```

```ts
// job test — the step guarantee, not the happy path
import type { JobHandle } from '@ultimat3/jobs';
import type { AnyMailDefinition } from '@ultimat3/mail';
import { expect, jobTest } from '@ultimat3/testing';

declare const nudgeEmail: AnyMailDefinition;
declare const onboardOrg: JobHandle<{ orgId: string }>;
declare const orgId: string;

jobTest('a resumed run replays its steps, and a mail blip retries the mail job', async ({
  clock,
  mail,
  runJobs,
}) => {
  mail.failOnce(nudgeEmail);
  await runJobs(onboardOrg, { orgId });
  clock.advance('3d');
  const resumed = await runJobs.drain();
  expect(resumed.steps['provision']?.executions).toBe(1);    // replayed from storage
  expect(resumed.steps['nudge']?.executions).toBe(1);
  expect(mail.outbox()).toHaveLength(1);                  // the nudge's send was refused

  clock.advance('1h');
  const retried = await runJobs.drain();
  expect(mail.outbox()).toHaveLength(2);                  // the mail job's retry lands
  expect(retried.steps['nudge']?.executions).toBe(1);        // and the step never ran again
});
```

`nudge` runs once: `send()` enqueues `mail.send` when a queue driver is installed, so `failOnce` fails the mail job, not the step (`examples/dummy/apps/web/app/orgs/jobs.job.test.ts`).

Generated scaffolds run and pass as generated, and go red when the declaration they pin changes (`packages/cli/src/templates/emitted-statements.test.ts`):

| Primitive | Scaffold |
|---|---|
| `action` / `mutator` | schema round-trip + one denial per policy branch |
| `query` (`live: true`) | snapshot + one incremental patch + one policy-filtered row |
| `job` | idempotency dedupe + one step-retry case |
| `route` | metadata presence, budget, offline strategy |
| `llm` prompt | an evals file — missing evals fails `x verify` |

## `x verify` — order and reasons

```
$ x verify
  ✓ typecheck  ✓ lint  ✓ boundaries  ✓ unit  ✓ contract  ✓ live  ✓ job  ✓ e2e
  ✗ migration drift
      X_DB_DRIFT: schema differs from migrations
        cause: table "posts" has column "publish_at" not present in any migration
        fix:   x db gen "add publish_at"
```

| # | Check | Fails on | Why here |
|---|---|---|---|
| 1 | typecheck | any error; `any` is banned by lint, not tolerated by a cast | fastest signal, and everything downstream assumes types hold |
| 2 | lint (Biome) | formatting, `any`, default exports, non-null assertions, a value-import of a type, an unused import or variable, a floating promise. **Not** bare `Error`, raw hex or a hardcoded string — this cell claimed all three until 2026-08-23 and `biome.json` declares no rule for any of them | seconds, and it catches the coding contract before an expensive test run |
| 2a | **errors** | an empty or unrunnable `fix:`, a declared code with no `wiki/Error-Codes-<owner>.md` row, a test reporting its own verdict with a bare `Error`, an `unknown` rendered into a `cause:`/`fix:` | the half lint was mis-credited with. [`04-error-contract.md`](./04-error-contract.md) |
| 3 | **import boundaries** | `site/` → `app/`, routes → DB, services → HTTP, framework tier violations | an import-scan pass; a boundary break invalidates the bundle-graph assumptions the later budget check depends on |
| 3a | file size | a source file over 500 lines | a file read; one file, one job is cheapest to check before anything runs |
| 3b | package shape | a workspace package missing `README.md`, `CLAUDE.md`, `tsconfig.json`, `src/index.ts` | four `stat` calls, and every later step assumes the package is navigable |
| 4 | unit tests | any failure | no DB, so still cheap; fails fast on logic |
| 5 | contract, live, job tests | any failure; a flake **is** a failure | needs cloned databases — first genuinely expensive step |
| 6 | **migration drift** | schema ≠ migrations ≠ catalog, or an irreversible migration without a marker | after tests, because tests are what would have exercised the new column |
| 7 | **contract diff** | a breaking change to a published action/query without a version bump | needs the manifest the previous steps validated |
| 8 | budgets | declared per-route `budget.js` exceeded or unmeasured; missing global `:root` style definitions; async `Page` without `load`; browser-only live reads without island execution | reads existing static-build stats/report and app registries; does not build |
| 9 | SEO + i18n | missing title/description, duplicate meta, broken internal link, missing i18n key | needs the built route table and the extracted key set |
| 10 | manifest freshness | `x.manifest.json` / `openapi.json` differ from what the code produces | last, because earlier steps may legitimately regenerate it |
| 11 | e2e | render modes, streaming, hydration, SW install, offline fallback, skew reload | needs built output prepared separately, not produced by step 8 |

Step 8 applies to apps with `app.config.ts`. It compares each declared `budget.js` with
`jsBytes` in `.x/build-stats.json`: minified, uncompressed JavaScript bytes. Missing measurements
fail for declared budgets, including an absent stats file or one written under stale measurement
rules. Routes explicitly marked `weighable: false` in `.x/static-report.json` are exempt and
printed as notes, not silently dropped. Source: `packages/cli/src/verify-checks.ts:226-275` and
`packages/cli/src/budgets.ts:176-224`.

The riders use the app's registries and source graphs: the global-style check requires `:root`
custom-property definitions in the CSS for each document surface, not a CSS-size limit
(`packages/cli/src/document-styles.ts:22-53`). The async-page check flags an async `Page` only
when `load` is undefined (`packages/cli/src/async-pages.ts:24-31`). The live-read check flags
browser-only realtime reads in route-relative import graphs when no island imports the module;
with `hydrate: 'never'`, it flags every such read. This is not complete browser-graph analysis
(`packages/cli/src/live-routes.ts:170-199`).

Ordering principle: **cheapest and most informative first**, and never run a check whose result would be meaningless because an earlier one failed. Steps 1–4 complete in seconds, which is what makes the local loop usable.

**Not all serial, `As of 2026-09-22`** (21.0.0). The static steps (`lint`, `boundaries`,
`filesize`, `package-shape`, `errors`) read the tree and write nothing a later step reads, so they
run **beside** the serial suites (`live`, `job`, `e2e`, `eval`). In an app `exercise` runs beside them too:
a child with its own clock, sealed network and scratch database. Those are one worker each, Postgres-
and browser-bound, and mostly waiting. `typecheck` stays first and alone, because `tsc -b` writes
`.tsbuildinfo` and `dist/`, and `unit` saturates every core. The static group used to be 127 s of a
395 s local run in which nothing else ran (`packages/cli/src/verify-run.ts`'s header). The
after-figure has not been measured in CI. `data.durationMs` in `--json` is now the wall time, not
the sum of the steps.

### Why it is the shippability contract

| Property | Consequence |
|---|---|
| CI runs exactly `x verify` | a check that lives only in CI is a check developers cannot run |
| One command, one exit code | "is this shippable" has a yes/no answer, not a dashboard |
| `--json` on the whole run | an agent parses failures, reads each `fix:`, applies it, re-runs — the loop closes without a human ([`04-error-contract.md`](./04-error-contract.md)) |
| Every check names a file and a fix | "budgets failed" is not an instruction; "chart.js via shared/ui/button.tsx" is |
| Flakes are failures | there is no `retry: 3`. A flaky test is fixed or deleted the day it flakes |
| No bypass | no `--skip`, no `SKIP_TESTS=1`. Green is the only definition of done (axiom 5) |

```json
{"ok":false,"checks":[{"name":"budgets","ok":false,"failures":[
  {"route":"site/pricing","metric":"js","actual":"61kb","limit":"40kb",
   "cause":"chart.js via shared/ui/button.tsx",
   "fix":"x fix boundary site/pricing/page.tsx"}]}]}
```

## Rules

- Never mock the database. Clone it.
- Never assert on wall-clock time. Advance the frozen clock.
- Never let a test reach the network unmocked — it fails by design.
- A flaky test is deleted or fixed the day it flakes.
- Every framework package ships at least 2 tests that would catch a real regression. `expect(true).toBe(true)` fails review.
- Tests live next to their source as `<file>.test.ts` ([`00-conventions.md`](./00-conventions.md)).
