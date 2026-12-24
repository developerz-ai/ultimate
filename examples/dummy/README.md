# 📮 Postly — the Ultimate reference app

The exact shape `x new` produces. A multi-tenant team blog: orgs, members, posts, comments,
likes, a billing plan, a nightly digest. Small enough to read in one sitting; it exercises
**all eight primitives** and every cross-cutting concern the framework claims to handle.

Ultimate's own CI runs `x verify` against this directory. If the framework regresses, this app
goes red first.

## Run it

```bash
bun install && x dev          # embedded Postgres, in-process NATS, S3 → local dir
x verify                      # the only gate: typecheck, lint, boundaries, 6 test types, budgets
x db migrate && x db seed dev # 2 orgs, 5 members across 4 timezones, 2 currencies — deterministic
```

**Try an invite** under `x dev`, where a signed-out browser is the demo viewer, ada:

1. `/orgs/invites`: invite `lin@postly.example`. No org has seated them.
2. Sign out, and in the browser's console: `document.cookie = 'postly_dev_persona=lin; path=/'`.
3. `/_x/mail`: open the link, sign in as a development user, accept.

[`invite.e2e.test.ts`](apps/web/e2e/invite.e2e.test.ts) walks the same way, and what follows once they
are removed.

**Seed and app share one store**, `As of 2026-08-23`. `packages/db/src/client.ts` names its driver
(`postgresDriver()`, or `memoryDriver()` under `bun test`) instead of taking `database()`'s default,
so what `x db seed dev` writes to the embedded PGlite is what the running app reads back. It did not
until then: the app took the module-private memory driver and had never read a row out of the
Postgres this line advertises (#270). Re-derive it: `x db migrate && x db seed dev` reports
`22 already stored`, and `await db.orgs.count()` against `.x/pgdata` answers **2** — it answered 0
before.

## Primitive → file

| Primitive | File | Shows |
|---|---|---|
| `entity` | [`packages/db/src/schema/plans.ts`](packages/db/src/schema/plans.ts) | `money()` column, invariant → CHECK constraint |
| `entity` | [`packages/db/src/schema/members.ts`](packages/db/src/schema/members.ts) | `tz()` + `locale()` per member, `orgId()` tenancy |
| `entity` | [`apps/web/app/posts/entity.ts`](apps/web/app/posts/entity.ts) | the feature's view schema (`PostView`) over the shared table |
| `entity` | [`packages/db/src/schema/connections.ts`](packages/db/src/schema/connections.ts) | `text().sealed()` — a credential, and the proxy exit a run leaves through, the database never holds in the clear and no serialiser carries |
| `entity` | [`packages/db/src/schema/webhook-endpoints.ts`](packages/db/src/schema/webhook-endpoints.ts) | an org's webhook receiver: the signing `secret` `.sealed()`, `disabledReason` the delivery mechanism's verdict, a `slot` unique per org that IS the cap · [`webhook-deliveries.ts`](packages/db/src/schema/webhook-deliveries.ts) is one row per attempt, numbered by a unique `seq` — Postly's own `WebhookLedger` table |
| `entity` | [`packages/db/src/schema/post-reviews.ts`](packages/db/src/schema/post-reviews.ts) | a post's one review, keyed `(orgId, postId)` so the tool that writes it is an upsert a replayed run cannot double |
| `entity` | [`packages/db/src/schema/runs.ts`](packages/db/src/schema/runs.ts) | one row per run: its job, and a `status` projected from its last phase event by the one writer of both |
| `entity` | [`packages/db/src/schema/run-events.ts`](packages/db/src/schema/run-events.ts) | one row per phase of a run; `seq` starts at 1 and the CHECK says so; `usage` is a `json()` column a schema validates |
| `policy` | [`apps/web/app/posts/policy.ts`](apps/web/app/posts/policy.ts) | `post:publish` = owns-or-org-admin, one definition, five surfaces. Both authoring forms, once each: `can()` where only an agent reads the denial, `definePolicy()` on `post:like` where a person does — same `Policy` object, and `deny:` is a message key so the refusal goes through `t()` |
| `action` | [`apps/web/app/posts/actions/`](apps/web/app/posts/actions/) | `createPost`, `publishPost`, `withdrawPost` (the write the blog's `onInvalidate: 'purge'` exists for), and `summarize` — an `llm()` model call, which is an action factory rather than a ninth primitive |
| `action` | [`apps/web/app/orgs/actions/`](apps/web/app/orgs/actions/) | `inviteMember`, `upgradePlan` (minor-unit arithmetic), `grantAvatarUpload` + `attachAvatar`, one `uploadFlow()` ([`avatar-upload.ts`](apps/web/app/orgs/actions/avatar-upload.ts)) |
| `action` | [`accept-invite.ts`](apps/web/app/orgs/actions/accept-invite.ts), [`revoke-invite.ts`](apps/web/app/orgs/actions/revoke-invite.ts) | the other two of the three `x g invite` writes: the mailed link seats the account that is signed in, in one transaction with the session ([`seats.ts`](apps/web/app/orgs/seats.ts)) |
| `action` | [`apps/web/app/settings/actions/`](apps/web/app/settings/actions/) | `savePreferences` — every action its own file, the layout `x g` writes · `subscribePush` / `unsubscribePush` — `pushSubscribe()` / `pushUnsubscribe()` from `@ultimat3/pwa`: this browser's Web Push subscription, stored against the member the request ran as |
| `action` | [`apps/web/app/runs/actions/`](apps/web/app/runs/actions/) | `startRun`, `answerPrompt`, `cancelRun` — each an MCP tool by one line, and served to machine callers under `/v1` by the bearer mount in [`api/index.ts`](apps/web/api/index.ts); `issueRunKey` mints the key |
| `policy` | [`apps/web/app/runs/policy.ts`](apps/web/app/runs/policy.ts) | rules that read `actor.orgId`, so a member, an agent and an API key pass the same predicate; `row === null` denies an answer or a cancel for a run nobody loaded |
| `mutator` | [`apps/web/app/posts/actions/like-post.ts`](apps/web/app/posts/actions/like-post.ts) | `likePost` — optimistic local twin, offline queue, `conflict: 'server-wins'` |
| `mutator` | [`apps/web/app/settings/actions/`](apps/web/app/settings/actions/) | `setTheme` (`'last-write-wins'`) and `toggleDigestOptIn` (`custom`, sticky unsubscribe) — the other two conflict strategies |
| `query` | [`apps/web/app/posts/live/live-feed.ts`](apps/web/app/posts/live/live-feed.ts) | `liveFeed` (`live: true`) + non-live `postBySlug` ([`queries/`](apps/web/app/posts/queries/): a read that is not subscribable is not in `live/`) |
| `query` | [`apps/web/app/runs/live/live-run-events.ts`](apps/web/app/runs/live/live-run-events.ts) | `liveRunEvents` — a run's events in `seq` order, pushed as the job writes them |
| `job` | [`apps/web/app/orgs/jobs/onboard-org.ts`](apps/web/app/orgs/jobs/onboard-org.ts) | `onboardOrg` — durable steps + `step.sleep('3d')` |
| `job` | [`apps/web/app/posts/jobs/notify-subscribers.ts`](apps/web/app/posts/jobs/notify-subscribers.ts) | `notifySubscribers` — fanout, `concurrency: 1` (one in flight across the fleet) |
| `job` | [`apps/web/app/digest/jobs/send-digest.ts`](apps/web/app/digest/jobs/send-digest.ts) | `sendDigest` — `cronJob()`: the job and the task that fires it (`sendDigest.schedule`, `0 3 * * *` UTC) in one declaration, its input built from the occurrence; 09:00 **local per member**, DST-correct, delivered one (org, zone) group at a time |
| `job` | [`apps/web/app/posts/backfills/post-excerpts.ts`](apps/web/app/posts/backfills/post-excerpts.ts) | `postExcerpts` — `backfill()` is a **job factory**, not a ninth primitive: one pass over the rows that are behind, every page in its own `step.run`, the checkpoint a cursor and never the page, the handler idempotent because `handle` is at-least-once |
| `job` | [`apps/web/app/runs/jobs/sync-connection.ts`](apps/web/app/runs/jobs/sync-connection.ts) | `syncConnection` — `scrape()` is a **job factory**: a recorded site (`fixtureBrowser`), `egress` looked up in the worker, one run per connection (`concurrency: { key, whenBusy: 'fail' }` → `X_JOB_KEY_BUSY`), a sealed stored session, a prompt a person answers mid-run over the event bus, and `onSettled` recording how each run ended and what it used |
| `action` | [`apps/web/app/posts/actions/`](apps/web/app/posts/actions/) | `summarizePosts` — `hive()`, a fan-out as one action: one `summarize` member per post, in the order asked, a foreign post failing alone · `reviewDraft` — `agent()`, a tool loop as one action: `summarize` under the same actor, and `publishPost` behind `mcpConfirmations` (`X_MCP_CONFIRMATION_PENDING` until a person approves those exact arguments) · `keepDraftReview` runs it and upserts the verdict on the post id the CODE was given — never a write the model can aim · `reviewDraftLater` — `agentJob()` over `keepDraftReview`: `actor` re-reads the member who asked on every attempt (a served worker is nobody), and the kept row is the answer because a queued run keeps no output · `requestPostsExport` enqueues the export below |
| `mutator` | [`apps/web/app/posts/actions/move-post-status.ts`](apps/web/app/posts/actions/move-post-status.ts) | `movePostStatus` — `transition()` over `posts.status`'s declared machine: one compare-and-set statement, `draft` ⇄ `scheduled`, `published` reachable only through `publishPost`; a `row:` loader so scheduling is owns-or-org-admin, as publishing is |
| `action` | [`apps/web/app/posts/actions/post-attachment.ts`](apps/web/app/posts/actions/post-attachment.ts) | `requestPostAttachment` + `confirmPostAttachment` — `uploadFlow()` returns the **pair**: a presigned PUT under the actor's org's `pending/`, then `promoteAttachment` onto the post (measured, sniffed, scanned); one `postAttach` rule, owns-or-org-admin on the row `target` loads, judges both halves |
| `job` | [`apps/web/app/posts/jobs/export-posts.ts`](apps/web/app/posts/jobs/export-posts.ts) | `exportPosts` — `exportRows()`: an org's posts to CSV parts plus a manifest on the app's disk, a page at a time |
| `job` | [`apps/web/app/posts/jobs/comment-posted.ts`](apps/web/app/posts/jobs/comment-posted.ts) | `commentPosted` — `notifier()`: the post's author is mailed about a comment, and pushed to every browser she subscribed (`pushChannel({ pusher: webPush() })`, each in its own locale, tagged by post), once per comment, through the delivery ledger |
| `job` | [`apps/web/app/webhooks/jobs/post-published-webhook.ts`](apps/web/app/webhooks/jobs/post-published-webhook.ts) | `postPublishedWebhook` — `webhook()`: one signed `post.published` delivery per live endpoint of the publishing org (`ctx.webhooks.announcePublished`, from `publishPost`), the org on the input so `tenant` and both seams name it, every attempt on [`ledger.ts`](apps/web/app/webhooks/ledger.ts) over `webhook_deliveries`, and an endpoint switched off after ten failures in a row · `addWebhookEndpoint` registers one (its URL screened by the delivery screen's rules) and answers its secret once; `removeWebhookEndpoint` revokes it |
| `job` | [`apps/web/app/billing/jobs/plan-prices.ts`](apps/web/app/billing/jobs/plan-prices.ts) | `planPrices` — `consumer()`: the billing vendor's price feed ([`vendor.ts`](apps/web/app/billing/vendor.ts), faked in memory), one run per vendor account re-armed by its `.supervisor` task, each batch and its cursor (`stream_cursors`) committed in one transaction |
| `job` | [`apps/web/app/billing/backfills/plan-catalog.ts`](apps/web/app/billing/backfills/plan-catalog.ts) | `planCatalog` — `backfill({ pages })`: the vendor's catalog imported page by page, only `{ cursor, rows }` checkpointed, so a killed pass asks for that page again and no earlier one |
| `job` | [`apps/web/app/mcp/jobs/purge-mcp-confirmations.ts`](apps/web/app/mcp/jobs/purge-mcp-confirmations.ts) | `purgeMcpConfirmations` — `purge()`: a month of MCP confirmations kept, the rest deleted hourly (`hourlyPurge` in `app/mcp/tasks/hourly-purge.ts`) |
| `action` | [`packages/mcp/src/confirmations.ts`](packages/mcp/src/confirmations.ts) | `confirmAgentPublish` — `mcpConfirmations()`: an agent's `publishPost` waits for a person to view and approve that exact call |
| `task` | [`apps/web/app/posts/tasks/hourly-likes.ts`](apps/web/app/posts/tasks/hourly-likes.ts) | `hourlyLikes` — a cron with an explicit `tz` that enqueues two jobs; a job fired on its own cron is a `cronJob()` instead |
| `route` | [`apps/web/site/page.tsx`](apps/web/site/page.tsx) | `static`, `hydrate: 'never'`, 0kb JS |
| `route` | [`apps/web/site/pricing/page.tsx`](apps/web/site/pricing/page.tsx) | `isr`, money formatted at the edge |
| `route` | [`apps/web/site/blog/[slug]/page.tsx`](apps/web/site/blog/%5Bslug%5D/page.tsx) | `isr` + `prerender()` + `ld.Article` |
| `route` | [`apps/web/site/blog/page.tsx`](apps/web/site/blog/page.tsx) | `isr` list — no `feed:` key on `defineRoute`; a feed would be its own URL behind an `api/` route, not a flag on the HTML page (no feed route exists yet) |
| `route` | [`apps/web/app/posts/new/page.tsx`](apps/web/app/posts/new/page.tsx) | `ssr` + `hydrate: 'never'` — a native `<form>` posting to an action, works before hydration and with JS disabled |
| `route` | [`apps/web/app/posts/[id]/page.tsx`](apps/web/app/posts/%5Bid%5D/page.tsx) | `ssr`, fresh per request |
| `route` | [`apps/web/app/feed/page.tsx`](apps/web/app/feed/page.tsx) | `stream`, `useQuery(liveFeed)` over the page's one socket in `feed.island.tsx` + a `<Hole>`-streamed activity badge, usable offline |
| `route` | [`apps/web/app/settings/page.tsx`](apps/web/app/settings/page.tsx) | `spa`, locale + timezone + theme pickers |
| `route` | [`apps/web/app/orgs/invites/page.tsx`](apps/web/app/orgs/invites/page.tsx), [`accept/page.tsx`](apps/web/app/orgs/invites/accept/page.tsx) | the roster, two native forms per person; and where the mailed link lands: `stream`, no island and no `policy`, an answer per reader (signed out, ready, a member already, a member elsewhere) |
| `route` | [`apps/web/app/runs/page.tsx`](apps/web/app/runs/page.tsx) | `ssr` + the run console island: `useQuery(liveRunEvents)` in `AsyncRegion`, the prompt form, a refused run said in words, what an ended run used, every write through the typed browser client |

## Why `packages/`

Shared code lives in packages so it is reusable across `apps/web`, `apps/admin`, the `worker`
role, and a future `apps/mobile` / `apps/desktop` — **without restructuring**. The boundary is
what keeps the app scalable as it grows, and `x verify` enforces it (`X_BOUNDARY_VIOLATION`).

| Package | Owns | Never |
|---|---|---|
| [`packages/domain`](packages/domain) | types, constants, plan catalog, invariant predicates | I/O of any kind — no DB, no fetch, no `Date.now()` |
| [`packages/db`](packages/db) | `entity()` declarations, migrations, cache tags, seeds | business logic, policy decisions |
| [`packages/core`](packages/core) | business services: billing math, digest scheduling, membership | HTTP awareness, rendering, direct SQL |
| [`packages/i18n`](packages/i18n) | `en` + `es` catalogs, feature-namespaced | strings that only one surface uses |
| [`packages/ui`](packages/ui) | app components on `@ultimat3/ui`: `PostCard`, `OrgSwitcher`, `PlanBadge` | fetching, business logic, its own authz |
| [`packages/mcp`](packages/mcp) | the app's own MCP tools + prompts | a second authz system — policies are reused verbatim |

Tiers: `domain` → `db` → `core` → (`i18n`, `ui`, `mcp`) → `apps/*`. Sideways and upward imports
are build errors.

Inside `apps/web` the split is by **surface** then by **feature**:

```
apps/web/site/     static/isr, 0kb JS, SEO-critical   — cannot import app/
apps/web/app/      auth'd, stream/spa, realtime       — imports api/ types only
apps/web/api/      actions + tasks, no rendering
apps/web/shared/   tokens, policies, entity types     — leaf, importable by both
apps/web/app/<feature>/{entity,repo,service,policy}.ts + {actions,live,queries,jobs,tasks}/<name>.ts + ui/
```

One primitive per file, in its kind's directory — the layout `x g` writes, and the only one: a
module `actions.ts` beside `actions/` is `X_LAYOUT_SIBLING_MODULE` ([Project
layout](../../wiki/Project-Layout.md#feature-slicing-inside-a-surface)). A mutator, a transition and
an `llm()`/`agent()`/`hive()` call live in `actions/`; every job factory but `backfill()` in `jobs/`.

## Cross-cutting checklist

| Concern | Where to look | Proof |
|---|---|---|
| **i18n** | [`packages/i18n/catalogs`](packages/i18n/catalogs) | zero hardcoded user-facing strings; `en` + `es` both complete, parity asserted in [`catalog.test.ts`](packages/i18n/src/catalog.test.ts) |
| **Dark theme** | [`apps/web/shared/global.scss`](apps/web/shared/global.scss) | every colour is `var(--color-*)`; no raw hex in any `.tsx` or `.scss`; the `:root` blocks that define those properties reach the document through [`shared/global.ts`](apps/web/shared/global.ts) |
| **Timezones** | [`packages/core/src/digest-schedule.ts`](packages/core/src/digest-schedule.ts) | member `tz` drives every `<DateTime>`; digest fires 09:00 local, DST-correct across the March/November transitions |
| **Money** | [`packages/core/src/billing.ts`](packages/core/src/billing.ts) | integer minor units, USD + EUR, arithmetic never leaves minor units, `Intl` only at the edge |
| **Offline** | [`apps/web/app/posts/actions/like-post.ts`](apps/web/app/posts/actions/like-post.ts) | `likePost` queues offline and reconciles; feed reads from the persisted store; [`site/offline/page.tsx`](apps/web/site/offline/page.tsx) is the required fallback |
| **Flags, push, service worker** | [`apps/web/app/runs/health/health-flag.ts`](apps/web/app/runs/health/health-flag.ts) | `runs.health` gates `/runs/health`'s `load`: served in [`flagged-route.e2e.test.ts`](apps/web/e2e/flagged-route.e2e.test.ts), a 404 that reads nothing when off in [`page.test.ts`](apps/web/app/runs/health/page.test.ts); `commentPosted`'s push decrypted at a fake push service in [`notifiers.job.test.ts`](apps/web/app/posts/notifiers.job.test.ts); an offline cold navigation served the fallback by the worker in [`offline-feed.e2e.test.ts`](apps/web/e2e/offline-feed.e2e.test.ts) |
| **Realtime** | [`apps/web/app/posts/[id]/page.tsx`](apps/web/app/posts/%5Bid%5D/page.tsx) | one record, many places — two islands read `posts:<id>` from the page's store; `useChannel(ORG_POSTS)` keeps it current, `useMutation(LIKE_POST)` writes it over HTTP |
| **Auth** | [`apps/web/app/auth/login.ts`](apps/web/app/auth/login.ts) | "log in with GitHub" is `defineAuth` + `oauthLogin`, ~12 lines; the round trip — 302 with an S256 challenge, a forged `state` refused, a session `authenticate()` resolves — is asserted in [`login.test.ts`](apps/web/app/auth/login.test.ts) against a stubbed provider, because no client id exists in CI. served by [`sign-in-routes.ts`](apps/web/app/auth/sign-in-routes.ts) on `runtime.routes`, its HTTP round trip in [`sign-in-routes.test.ts`](apps/web/app/auth/sign-in-routes.test.ts), and the session resolved to a member by [`authenticator.ts`](apps/web/app/auth/authenticator.ts) |
| **AI-first** | [`packages/mcp/src/tools.ts`](packages/mcp/src/tools.ts) | every exposed action is an MCP tool with the *same* policy; admin ships its own MCP surface |
| **Admin** | [`apps/admin/app/admin/admin.ts`](apps/admin/app/admin/admin.ts) | the whole dashboard, mounted under `/admin` by one `defineAdmin` — and the run console's operator view with no page of its own: `running` / `failed` tabs with counts, a run's events as related rows, `cancel` on a live run or a selection |
| **Prompts** | [`apps/web/app/posts/prompts`](apps/web/app/posts/prompts) | versioned `.md` artifact + typed slots + a scored eval |
| **Models** | [`apps/web/app/models.ts`](apps/web/app/models.ts) | the app registers every model it names (`registerModel`, source and date beside each number); a prompt imports the id, never spells it |

## Six test types

| Type | File |
|---|---|
| unit | [`packages/core/src/digest-schedule.test.ts`](packages/core/src/digest-schedule.test.ts), [`billing.test.ts`](packages/core/src/billing.test.ts) |
| contract | [`apps/web/app/posts/actions.contract.test.ts`](apps/web/app/posts/actions.contract.test.ts) |
| live | [`apps/web/app/posts/live.live.test.ts`](apps/web/app/posts/live.live.test.ts) |
| job | [`apps/web/app/orgs/jobs.job.test.ts`](apps/web/app/orgs/jobs.job.test.ts) |
| e2e | [`apps/web/e2e/offline-feed.e2e.test.ts`](apps/web/e2e/offline-feed.e2e.test.ts) |
| eval | [`apps/web/app/posts/prompts/summarize.eval.test.ts`](apps/web/app/posts/prompts/summarize.eval.test.ts) |

## Fault drills

Not a test type and not a gate step: `x drill` boots this app's `web` and `worker` as processes on
a scratch database behind a fault proxy and plays a failure under load. The load reads the four
`site/` pages and posts `contactSales` — the one action an anonymous caller may run, each request
a fresh seeded enquiry — so every request enqueues `sendSalesReceipt` and the worker drills have
jobs to reclaim. `endSession` is left out by its `exercise.ts` entry.

```bash
docker compose -f docker/docker-compose.test.yml up -d --wait   # from the repo root
set -a; . docker/test-services.env; set +a
bun run x -- drill worker-sigkill --cwd examples/dummy --json
```

| Drill | Here, `As of 2026-11-06` |
|---|---|
| `pg-blackhole` `pg-slow` `pg-restart` `worker-sigkill` `worker-sigterm` `web-sigterm` | held; CI's `fault-drills` runs `pg-blackhole`, `worker-sigkill`, `web-sigterm` |
| `redis-down` `nats-down` | refused, `X_DRILL_SERVICE_MISSING`: no `redis` tier, an in-memory transport |

## Files you must not hand-edit

| File | Author |
|---|---|
| `x.manifest.json` | generated every build; drift fails `x verify` |
| `openapi.json` | generated from action/query declarations |
| `packages/db/migrations/*.sql` | generated by `x db gen`; edit the entity, regenerate |
