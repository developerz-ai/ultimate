# @ultimat3/notify

Notifications as one declaration: channel fan-out, a preference gate, a digest window, a delivery
ledger and an in-app inbox.

`bun add @ultimat3/notify` · guide: [Notify](https://github.com/developerz-ai/ultimate/wiki/Notify)

`notifier()` is a **job factory** — it returns a `JobHandle`, so a notification inherits retry, the
dead-letter path, cancellation, `x jobs show` and its manifest row. It is not a ninth primitive.

## The declaration

```ts
import type { MailDefinition } from '@ultimat3/mail';
import { send } from '@ultimat3/mail';
import type { Recipient } from '@ultimat3/notify';
import { inAppChannel, mailChannel, notifier, t } from '@ultimat3/notify';

interface CommentPosted {
  readonly commentId: string;
  readonly postId: string;
  readonly orgId: string;
  readonly author: string;
}

// The app's own template, and the app's own repository — `./mail.ts` and a service its boot
// installed. Neither ships here: this package knows a mailer and an audience, not your tables.
declare const postCommented: MailDefinition<{ readonly comments: readonly CommentPosted[] }>;
declare const posts: {
  subscribers(postId: string, signal: AbortSignal): Promise<readonly Recipient[]>;
};

export const commentPosted = notifier({
  name: 'post.commented',
  input: t.object({ commentId: t.uuid, postId: t.uuid, orgId: t.uuid, author: t.string }),
  // Required, exactly as on job(): the org this run acts under.
  tenant: (params) => params.orgId,
  // Required, exactly as job().idempotencyKey is — and it is the SAME value: the queue's dedupe
  // key and the delivery ledger's event column ask one question. Name the ONE thing that happened,
  // the comment and not its post: two events with one key are one notification.
  key: (params) => `comment:${params.commentId}`,
  // Resolved on the worker, inside a durable step. Omit it and every enqueue names its own.
  // `ctx.signal` is the run's cancellation — hand it to anything that can block.
  recipients: ({ input, ctx }) => posts.subscribers(input.postId, ctx.signal),
  deliver: [
    // Fires immediately: no wait.
    { channel: inAppChannel() },
    // Waits ten minutes, then re-reads the condition. A subscriber who muted the thread in
    // minute three gets nothing.
    {
      // The type argument is what types `mail.batch[n].params`: `NoInfer` on `deliver` stops the
      // channel from deciding what the params are — the schema above already did.
      channel: mailChannel<CommentPosted>({
        mailer: {
          send: async (mail) => {
            // `batch` is never empty: one event for an immediate send, the whole window for a
            // digest. Oldest first, so the newest is the last. ONE mail for all of it.
            const comments = mail.batch.map((event) => event.params);
            await send(postCommented, { comments }, { to: mail.to, locale: mail.locale ?? 'en' });
          },
        },
      }),
      wait: '10m',
      unless: ({ event }) => event.params.author === 'system',
      // Coalesce every comment on this post for one person into one email per hour.
      digest: { window: '1h', group: (event) => event.params.postId },
    },
  ],
});
```

Enqueued like any other job:

```ts
import type { JobHandle } from '@ultimat3/jobs';
import type { NotifyPayload } from '@ultimat3/notify';

// The declaration above: `notifier()` returns a JobHandle, so this IS the job's own enqueue.
declare const commentPosted: JobHandle<
  NotifyPayload<{ commentId: string; postId: string; orgId: string; author: string }>
>;
declare const commentId: string;
declare const postId: string;
declare const orgId: string;
declare const author: string;

await commentPosted.enqueue({ params: { commentId, postId, orgId, author } });
// …or with the audience handed in, `noticed`'s `.deliver(recipients)`:
await commentPosted.enqueue({
  params: { commentId, postId, orgId, author },
  recipients: [{ id: 'u_1', to: 'ana@example.com', locale: 'en-GB', tz: 'Europe/London' }],
});
```

**`key` names one event.** Two enqueues with one key are one notification: the queue drops the second
while the first is live, and the ledger settles its channels once. Keyed by the post, three comments
in an hour are one row, and the digest holds the first. Nothing warns: a repeat is what a key is for,
and only you know whether the second enqueue was one. The check to make: a digest whose `group` names
everything its `key` names holds one event at most.

**Two orgs may answer one `key`** (`week:52`), when `tenant` names the org: each org's delivery and
inbox row is its own. A digest window is the person's, across their orgs: name the org in `group`
for one each. Each event goes to the address its own run had (`recipient.to`), so a window with two
addresses in it is two deliveries, and the preference store is asked about each event with that address. A channel is told whose an event of a digest is: `tenantOf(event)`, beside `batch`.
One that hands a provider an idempotency key builds it on `dedupeKey`: the same on every attempt and
no other org's, where a digest's `event` is the newest its gates left, and may be another on the
retry. An app-written `DeliveryLedger` gets the org as `claim.tenant` and an `InboxStore` as
`write.tenant`; one that ignores it takes the second org's for a replay. Under `tenant: 'none'`
there is no org to tell apart: put it in the `key`.

The payload nests `params` rather than spreading it, so an app whose notification is *about*
recipients cannot collide with the framework's own key.

## Installing the stores

One field, `notifyStores:`, in `apps/<app>/runtime.ts`; the boot installs it. Whole-object
replacement, never a merge. A store's author imports the interfaces and `installNotifyStores`
from `@ultimat3/notify/adapter` — never the `.` barrel.

```ts
import type { PgExecutor } from '@ultimat3/jobs';
import type { NotifyStores } from '@ultimat3/notify';
import { postgresDeliveryLedger, postgresDigestStore, postgresInboxStore } from '@ultimat3/notify';

declare const executor: PgExecutor;   // `@ultimat3/db`'s dbExecutor()
declare const idempotency: { readonly windowMs: number };   // the boot's own store
// The app's preference table, behind whatever taxonomy it named.
declare const prefs: {
  allowed(recipients: string[], notifier: string, channel: string, at: Date): Promise<string[]>;
};

const notifyStores: NotifyStores = {
  // `windowMs` is how long a settled claim is kept. NEVER SHORTER than your idempotency window —
  // a job replayed inside that window against a purged claim claims cleanly and sends twice.
  ledger: postgresDeliveryLedger({ executor, windowMs: idempotency.windowMs }),
  inbox: postgresInboxStore({ executor }),
  // `x_notify_digests`: a window survives a restart and every replica joins the same one.
  digest: postgresDigestStore({ executor }),
  preferences: {
    // The GATE ships; what it reads never does. Your taxonomy, your quiet hours.
    // ONE read per chunk of ≤ NOTIFY_CHUNK_SIZE (500) recipients: answer the ids that may be reached.
    allowsMany: ({ recipients, notifier: name, channel, ctx }) =>
      prefs.allowed(recipients.map((r) => r.id), name, channel, ctx.now()),
  },
};

export const runtime = { notifyStores };
```

| Store | Default | Why |
|---|---|---|
| `ledger` | `memoryDeliveryLedger()` in development and test; in staging and production the first claim refuses `X_NOTIFY_STORE_MISSING` | one process is deduped by a heap map; two replicas or a restart are not, so a deploy names `postgresDeliveryLedger({ executor: dbExecutor() })` |
| `preferences` | `allowAllPreferences()` | denying by default is a notifier that silently delivers nothing |
| `inbox` | **none** — `X_NOTIFY_STORE_MISSING` | a message written to nowhere is worse than a refusal |
| `digest` | **none** — `X_NOTIFY_STORE_MISSING` | same. `memoryDigestStore()` for one process; `postgresDigestStore({ executor })` keeps a window across a restart and gives two replicas ONE window (a partial unique index on the open one), so exactly one run owns its flush |

**One attempt owns a delivery.** `claim` answers `owned`, `sent` or `held`: a live `sending` row
is held for `reclaimAfterMs` (`DEFAULT_DELIVERY_RECLAIM_MS`, 5 min; set it longer than your slowest
send, on either ledger). A second attempt beside it sends nothing and raises `X_NOTIFY_DELIVERY_HELD`,
and the job retries once the window has passed. `settle(claim, status, at, claimId)` answers `false`
and changes nothing for an attempt that no longer owns the row. An app's own `DeliveryLedger`
implements both.

`executor` is a structural `{ query(sql, params) }` — `@ultimat3/db`'s `dbExecutor()` is the
framework's own. `Bun.sql` does **not** satisfy it.

## Retention

All three tables grow with traffic, and the boot's hourly `x.purge` job sweeps them — but only
against the **Postgres** stores. `postgresInboxStore` carries `purgeBefore`, `postgresDeliveryLedger`
and `postgresDigestStore` carry `purgeExpired`; the memory ones do not, and a boot that installed a
memory store sweeps nothing. The methods are on those stores' own wider types (`PostgresInboxStore`,
`PostgresDeliveryLedger`, `PostgresDigestStore`), not on the seams, so an app that wrote its own implementation
is unaffected.

| Table | Window | Default |
|---|---|---|
| `x_notify_deliveries` | `postgresDeliveryLedger({ windowMs })` | 24 h. A settled claim ages from its **last** attempt — `settle` moves `at` |
| `x_notify_inbox` | `notify.inboxReadRetentionMs` / `notify.inboxUnreadRetentionMs` in `app.config.ts` | **neither** — never swept |
| `x_notify_digests` | `postgresDigestStore({ retentionMs })` | 7 days after a window CLOSED. A drained window is already gone; this takes one whose flush dead-lettered. Batched: 1,000 rows per statement, at most 50 per pass |

The inbox default is deliberate and is not a missing number. An inbox row is a message a person has
not read yet, so when it disappears is your decision, not the framework's — which is why the key
lives in **your** config and why there are two of them: read notices gone in a month with unread
ones kept forever is the shape most apps want, and it is only expressible if the two windows are
separate.

Deliveries and the inbox go 5,000 rows a statement, at most 200 statements a pass: a window set on a
table that has grown for years is caught up with over some hours.

```ts
// app.config.ts
notify: { inboxReadRetentionMs: 30 * 24 * 60 * 60 * 1000 }
```

A read row ages from `read_at` and an unread one from `created_at` — ageing a read row from
`created_at` would delete a notification the moment the recipient opened an old one.

## Channels

```ts
import { bulkChannel, deliveryChannel } from '@ultimat3/notify';

// The app's SMS vendor and its Slack webhook — a channel is where an SDK belongs.
declare const smsService: {
  send(to: string, payload: unknown, init: { signal: AbortSignal }): Promise<void>;
};
declare const SLACK_URL: string;

// One call per recipient. The retry unit is one address.
export const sms = deliveryChannel('sms', async ({ recipient, event, signal }) => {
  await smsService.send(recipient.to ?? '', event.params, { signal });
});

// ONE call for the whole audience — a Slack post, a webhook, a digest to an ops channel.
export const slack = bulkChannel('slack', async ({ recipients, event, signal }) => {
  await fetch(SLACK_URL, {
    method: 'POST',
    body: JSON.stringify({ text: `${String(recipients.length)} watchers`, event: event.key }),
    signal,
  });
});
```

`inAppChannel()`, `mailChannel({ mailer })` and `pushChannel({ pusher, message })` ship. `mailChannel`
takes a **structural** `Mailer` — one method, no dependency on `@ultimat3/mail`, which is the same
tier — and `pushChannel` a structural `Pusher`, for the same reason about `@ultimat3/pwa`.

### Push

`pushChannel` sends one notification to **every device the recipient subscribed**, each rendered in
the locale that browser subscribed with. `@ultimat3/pwa`'s `webPush()` is the pusher: RFC 8291
encryption and RFC 8292 (VAPID) signing on WebCrypto, over the runtime the boot installs once
`app.config.ts` says `pwa: { push: true, vapid: { subject } }`.

```ts
import { notifier, pushChannel, t } from '@ultimat3/notify';
import { webPush } from '@ultimat3/pwa';

export const commentPushed = notifier({
  name: 'post.commented.push',
  input: t.object({ commentId: t.uuid, postId: t.uuid, author: t.string }),
  tenant: 'none',
  key: (params) => `comment-push:${params.commentId}`,
  deliver: [
    {
      channel: pushChannel<{ commentId: string; postId: string; author: string }>({
        pusher: webPush(),
        // Catalog KEYS, never text. `tag` is the device's collapse key — set it: a retried delivery
        // re-sends to the devices that already got it, and the tag makes that a replacement.
        message: ({ event }) => ({
          titleKey: 'push.comment.title',
          bodyKey: 'push.comment.body',
          params: { who: event.params.author },
          url: `/posts/${event.params.postId}`,
          tag: `post:${event.params.postId}`,
        }),
      }),
    },
  ],
});
```

| `NotifyPushMessage` | |
|---|---|
| `titleKey`, `bodyKey`, `params`, `actions[].titleKey` | catalog keys, rendered per subscription |
| `url` | a path on this app — a tap opens it, anything else opens the root |
| `tag`, `renotify`, `requireInteraction`, `icon`, `badge` | the Notifications API's, as the worker shows them; `renotify` needs a `tag` |
| `ttlSeconds`, `urgency`, `topic` | RFC 8030 — how long the push service holds it, how hard it wakes the device, and its collapse key while the device is offline |

A recipient with no subscription is not a failure: the delivery settles, as `mailChannel` settles an
addressless recipient. A push service that answers 429 or 5xx throws `X_PWA_PUSH_FAILED` after every
other device was tried, so the job retries; 404/410 deletes the subscription.

### Native push — APNs and FCM

`nativePush({ devices, apns, fcm })` is a pusher for iOS and Android apps, `As of 2026-11-06`: APNs
token auth (an ES256 JWT over the team's `.p8` key, HTTP/2) and FCM HTTP v1 (an RS256
service-account assertion exchanged for an OAuth token), both on WebCrypto through core's
`outbound()` with a deadline — no SDK. Each credential is minted once and re-minted before it
expires (APNs at 50 of its 60 minutes, Google's 5 minutes early); concurrent sends share one mint.

```ts
import {
  memoryPushDeviceStore,
  nativePush,
  notifier,
  pushChannel,
  pushRegister,
  t,
} from '@ultimat3/notify';

// `postgresPushDeviceStore({ executor: dbExecutor() })` in production: `x_push_devices`.
const devices = memoryPushDeviceStore();

// An action: its route, typed client, MCP tool and policy. Stored against `ctx.actor.id`.
export const registerDevice = pushRegister({
  permission: 'push:subscribe',
  platforms: ['ios', 'android'],
  devices,
});

const phones = nativePush({
  devices,
  apns: { teamId: 'TEAM123456', keyId: 'KEY1234567', topic: 'com.example.app' },
  fcm: { projectId: 'example-app', clientEmail: 'push@example-app.iam.gserviceaccount.com' },
});

export const approvalRequested = notifier({
  name: 'approval.requested',
  input: t.object({ approvalId: t.uuid }),
  tenant: 'none',
  key: (params) => `approval:${params.approvalId}`,
  deliver: [
    // DATA-ONLY: the id, nothing a lock screen or the provider could read. The app wakes and
    // fetches the rest over its own API.
    {
      channel: pushChannel<{ approvalId: string }>({
        pusher: phones,
        data: ({ event }) => ({ approvalId: event.params.approvalId }),
      }),
    },
  ],
});
```

| Piece | |
|---|---|
| private keys | never options: `ULTIMATE_APNS_PRIVATE_KEY` (the `.p8`) and `ULTIMATE_FCM_PRIVATE_KEY` (the service account's `private_key`), read from the environment when a token is minted — `x secrets set <name>` — and boxed in a `Secret` at once. Missing is `X_ENV_MISSING`, unreadable `X_CONFIG_INVALID`, each naming the variable and never its value |
| registration | `pushRegister({ permission, platforms, devices })`; `previousToken` forgets the token the OS rotated away. `pushUnregister(…)` on sign-out — a token registered by a second person on the same phone is theirs now. Past `PUSH_DEVICES_PER_ACTOR` (20) the caller's oldest registration is evicted. An agent never registers. An iOS token is hex (it is spliced into the APNs path), an Android one FCM's alphabet — anything else is a 422 |
| data-only | `pushChannel({ pusher, data })`: APNs `background` at priority 5 with `content-available: 1`, FCM with no `notification` block. At most 8 string keys, 256 characters each, no provider-reserved key (`aps`, `notification`, `google.*`…) — else `X_NOTIFY_PUSH_MESSAGE_INVALID` before a request. `webPush()` has no `sendData`, so handing it a `data` channel is a type error |
| visible | `pushChannel({ pusher, message })` as for the web: title and body rendered per device locale; `url` travels as data; `topic ?? tag` is the collapse id, any text (APNs takes 64 bytes of printable ASCII, so a longer or other one is sent there as its `fingerprint()`, the same for the same tag); `urgency` low/very-low sends at the lower priority. `icon`, `badge`, `actions`, `requireInteraction`, `renotify` have no native meaning and are not sent |
| native-only | `sound` (both), `interruptionLevel` and `category` (APNs `aps`), `channelId` (FCM `android.notification`) on the same message; `webPush()` ignores them. `sound`: `'default'`, or a bundled sound by its APNs file name / FCM `res/raw` name (no extension); unset, APNs alerts silently and Android 8+ plays the channel's sound. Names of 1–64 `A-Za-z0-9._-`, any position, else `X_NOTIFY_PUSH_MESSAGE_INVALID` with `meta.field` before a request. Unset, the wire is unchanged |
| report | `nativePush({ onReport })` gets `{ to, kind, report }` per settled send — `NativePushReport { accepted, refused, removed, skipped }`, per device. `accepted` = the provider took it, never "delivered" |

| Provider answer | What happens |
|---|---|
| 2xx | accepted by the provider (`report.accepted`) |
| APNs 410, FCM `UNREGISTERED` | `X_NOTIFY_PUSH_DEVICE_GONE`: the row is deleted, logged, and the delivery still settles. A bare FCM 404 is **not** gone (a wrong `projectId` is a 404 too) |
| APNs 400 `BadDeviceToken`, FCM 400 `INVALID_ARGUMENT` on `message.token` | `X_NOTIFY_PUSH_PROVIDER_REFUSED` with `meta.badToken`; counted on the row, which is deleted on the `PUSH_BAD_TOKEN_LIMIT`th (3) answer in a row — never the first (`BadDeviceToken` is also a sandbox token sent to production). A delivery resets the count. An `INVALID_ARGUMENT` on the payload never counts |
| 401/403, or Google refusing the assertion | `X_NOTIFY_PUSH_PROVIDER_REFUSED` with `meta.credential`: that provider's fan-out stops on its first device, the cached credential the refused request carried is dropped (only that one — a straggler's late 403 keeps a fresh token), and the refusal fails the delivery as `terminal` |
| another 4xx | `X_NOTIFY_PUSH_PROVIDER_REFUSED`, logged; the next device is tried. When no device took it, the refusal fails the delivery |
| 429, 5xx, timeout | rethrown after every other device was tried — the job's retry |

### SMS — the `smsTransport` port

```ts
import { smsChannel } from '@ultimat3/notify';
import type { SmsTransport } from '@ultimat3/notify/adapter';

interface LoginCode {
  readonly code: string;
}

// a notifier's channel: the body is a catalog key, rendered in the recipient's locale
export const loginCodeSms = smsChannel<LoginCode>({
  message: ({ event }) => ({ key: 'sms.login_code', params: { code: event.params.code } }),
  numberOf: (recipient) => recipient.to, // the default: E.164, `+4915112345678`
});

// apps/<app>/runtime.ts — the provider is the app's adapter (Twilio, Vonage, SNS)
declare function twilioSms(config: { readonly from: string }): SmsTransport;
export const runtime = { smsTransport: twilioSms({ from: '+15550100000' }) };
```

| Rule | Detail |
|---|---|
| one port | `SmsTransport` (`send(message) → { transport, id, to, idempotencyKey }`) on `@ultimat3/notify/adapter`, installed from `smsTransport:` in `runtime.ts` (`installSmsTransport`, an `adapterSlot`). Proved by `smsTransportConformance` (`@ultimat3/testing/conformance`) |
| default | `memorySmsTransport()` in development/test; anywhere else the first send is `X_NOTIFY_SMS_TRANSPORT_MISSING` (terminal) — a heap that swallows a login code is not a default |
| the text is a catalog key | `message` answers `{ key, params }`, rendered in `recipient.locale` (else the app's fallback) by `translatorFor` — never text |
| E.164 or refused | `assertSmsNumber` before render or send: a local spelling is `X_NOTIFY_SMS_NUMBER_INVALID` (terminal), the number never in the cause. Every transport calls it too (the suite checks). No number is skipped and logged `notify.address_missing`, as mail |
| one key per delivery | `smsIdempotencyKey(notifier, dedupeKey, channel, recipient)`, no number in it: the same on every attempt, whatever is muted in between. `dedupeKey` is the event's key and org, or the digest's window. 33.4 names a text by its event's key alone, so during a deploy from it one whose answer was lost, tried again by a pod of the other release, goes out twice (never under `tenant: 'none'`, a digest aside: that key is the same in both) |


## The inbox

```ts
import type { Ctx } from '@ultimat3/core';
import { requireInbox } from '@ultimat3/notify';

declare const ctx: Ctx;   // the request context; `ctx.actor` is who is reading

const store = requireInbox('post.commented');
const page = await store.list({ recipient: ctx.actor.id, limit: 50 });
const badge = await store.unreadCount(ctx.actor.id);
await store.markSeen({ recipient: ctx.actor.id, at: ctx.now() });
await store.markRead({ recipient: ctx.actor.id, ids: [page[0]?.id ?? ''], at: ctx.now() });
```

`seenAt` and `readAt` are two facts — showing the badge does not dismiss the message — and the
unread count is **derived** from `readAt is null`, never stored, so the badge and the list cannot
disagree. Every write is scoped by recipient: an id somebody else named is simply absent.

## Delivery order

Each `deliver` entry fires at its own `wait`, measured from the moment the run opened, and a digest
when its window ends: neither holds another channel back. An in-app channel beside an e-mail with a
one-hour digest arrives now. `if`, `unless` and the
recipients' preferences are asked **after** the wait, inside the step that delivers — a condition
that goes false during a ten-minute delay sends nothing. A step that finished keeps its answer, so a
channel skipped at noon does not fire when the run wakes at one for a later entry; a step that
FAILED asks again on its retry, and somebody who opted out in between gets nothing. `As of 2026-12`.

A digest asks twice: preferences and gates when the event joins the window, checkpointed
(`digest-allowed:<channel>:chunk-<n>`), and both again when the window closes, the gates once per
event held in it and so the preferences, each with that `event` and the `ctx` of its own org,
whichever run sends. `ctx.actor` is the worker's in every run, never whoever caused the event: put
their id in the `params`. The window of somebody who opted out meanwhile is emptied and
never sent.

A digest event goes out as its own run knew the person: the address, and since 33.6 the `locale` and the
`tz`. One person with a number in each of two orgs gets two texts, each in its own language; two runs that
name one address get one, in the newer of the two. An event an older release put in the window takes what
it lacks from the run that sends.

**One channel's failure holds back no other that is due** (since 33.6). With push first and its provider
down, the in-app row is written on the first attempt; then the attempt fails, and the retry sends push
alone. A failed attempt waits for nothing: an entry whose `wait` is not over yet is the retry's, or never
comes when that was the last one. The same inside one channel: an audience over 500 goes out in chunks,
and an address refused for good in the first no longer ends the run before the next. While a retry is
coming, the next chunk waits for it. And inside a digest: when `if`, `unless` or the preferences throw about
one event, the address that event is for waits for the retry, and every other one is sent its digest. Of
several failures the run fails with the first one that a retry follows: a delivery another attempt holds
(`X_NOTIFY_DELIVERY_HELD`) is asked for again though the last attempt failed for somebody else.

The run that opened a window is the only one that closes it, and other runs' events are in it. So a
channel that fails for good (its last attempt, or a terminal refusal) while a window is still open
does not end the run there: it is logged as `notify.failure_held`, and the run goes on to its end. The
window is sent when it ends, the channels still waiting go at their own time, one after the window
included, and then the run fails with that error. The held channel is tried once more each time the
run wakes.

## At-least-once

A job body runs before its checkpoint lands. Two layers stop a double send: the step checkpoint
(`deliver:<channel>:chunk-<n>`, one step per 500 recipients; a bulk channel's is
`deliver:<channel>`), and the delivery ledger's atomic claim on
`(notifier, key, channel, coalesce(recipient, ''))` — taken before the send, settled after. A claim
that already reads `sent` answers `false`. `memoryDeliveryLedger` keys and settles exactly as the
Postgres ledger does — a null and an empty recipient are one row, and a `settle` with no claim
records nothing; another org's row (`claim.tenant`) is no replay (`deliveryLedgerConformance` in `@ultimat3/testing/conformance` runs one suite
against both).

A bulk channel claims **one** row for the whole audience, with a null recipient: half a bulk POST is
not a state this package can represent. That null is why the key coalesces rather than naming the
column: NULLs are distinct in a plain unique index, so a bulk claim would otherwise be claimable
without bound and every replay would re-send the whole audience.

## Errors

| Code | When |
|---|---|
| `X_NOTIFY_CHANNELS_EMPTY` | `deliver: []` — refused at declaration |
| `X_NOTIFY_CHANNEL_DUPLICATE` | two deliveries name one channel; the ledger keys on it |
| `X_NOTIFY_DIGEST_UNSUPPORTED` | a digest window on a bulk channel |
| `X_NOTIFY_FANOUT_TOO_WIDE` | more recipients than `maxRecipients` (default 500) |
| `X_NOTIFY_STORE_MISSING` | an inbox or digest channel with no store installed |
| `X_NOTIFY_DELIVERY_FAILED` | a channel's `deliver` threw; the run retries on its policy — unless the channel's error was classified `terminal` (`X_NOTIFY_PUSH_PROVIDER_REFUSED`, a mail provider's permanent refusal), which the wrapper keeps |
| `X_NOTIFY_PUSH_DEVICE_GONE` | APNs 410 / FCM `UNREGISTERED`: the device row is deleted, nothing fails |
| `X_NOTIFY_PUSH_PROVIDER_REFUSED` | APNs or FCM refused for good: a credential, a topic or project, a payload limit |
| `X_NOTIFY_PUSH_MESSAGE_INVALID` | a data-only push carrying more than ids |
| `X_NOTIFY_SMS_TRANSPORT_MISSING` | an SMS sent outside development/test with no `smsTransport:` installed |
| `X_NOTIFY_SMS_NUMBER_INVALID` | an SMS number that is not E.164 |

### Error classes

Every error class `src/index.ts` exports, for `instanceof` inside one process. Across a wire or
a job boundary the class is gone and the `code` is what survives — match on that.

| Class | Code | Declared in |
|---|---|---|
| `NotifyChannelDuplicateError` | `X_NOTIFY_CHANNEL_DUPLICATE` | `src/errors.ts` |
| `NotifyChannelsEmptyError` | `X_NOTIFY_CHANNELS_EMPTY` | `src/errors.ts` |
| `NotifyDeliveryFailedError` | `X_NOTIFY_DELIVERY_FAILED` | `src/errors.ts` |
| `NotifyDigestUnsupportedError` | `X_NOTIFY_DIGEST_UNSUPPORTED` | `src/errors.ts` |
| `NotifyFanoutTooWideError` | `X_NOTIFY_FANOUT_TOO_WIDE` | `src/errors.ts` |
| `NotifyPushDeviceGoneError` | `X_NOTIFY_PUSH_DEVICE_GONE` | `src/push-errors.ts` |
| `NotifyPushMessageInvalidError` | `X_NOTIFY_PUSH_MESSAGE_INVALID` | `src/push-errors.ts` |
| `NotifyPushProviderRefusedError` | `X_NOTIFY_PUSH_PROVIDER_REFUSED` | `src/push-errors.ts` |
| `NotifySmsNumberInvalidError` | `X_NOTIFY_SMS_NUMBER_INVALID` | `src/sms-errors.ts` |
| `NotifySmsTransportMissingError` | `X_NOTIFY_SMS_TRANSPORT_MISSING` | `src/sms-errors.ts` |
| `NotifyStoreMissingError` | `X_NOTIFY_STORE_MISSING` | `src/errors.ts` |

## Boundary

Tier 4. May import tiers 0-3 — enforced by `bun run boundaries`. Its real imports are `core`,
`schema`, `i18n`, `time`, `policy`, `action` and `jobs`, so tier 4 is its floor. See [`CLAUDE.md`](./CLAUDE.md).

## Supporting exports

`As of 2026-11-02`.

| Name | What |
|---|---|
| `DeliveryClaimAnswer` | what `DeliveryLedger.claim` answers: `{ outcome: 'owned', claimId }`, `{ outcome: 'sent' }` or `{ outcome: 'held', retryAfterMs }` |
