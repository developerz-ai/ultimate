# @ultimat3/mail ✉️

Transactional email as data. One template renders **both** an HTML part and a plain-text part,
every string is an i18n key, every colour is a design token, and delivery is a job.

`bun add @ultimat3/mail` · guide: [Mail](https://github.com/developerz-ai/ultimate/wiki/Mail)

```ts
import { defineMail, send, blocks, t } from '@ultimat3/mail';
import { type Ctx } from '@ultimat3/core';

declare const user: { readonly id: string; readonly name: string; readonly email: string; readonly role: string };

declare const url: string;
declare const ctx: Ctx;

export const receiptMail = defineMail({
  id: 'receipt',
  subject: 'mail.receipt.subject',            // an i18n key, never a literal
  input: t.object({ name: t.string, url: t.url }),
  template: ({ data }) => [
    blocks.heading('mail.receipt.heading', { name: data.name }),
    blocks.paragraph('mail.receipt.body'),
    blocks.button('mail.receipt.cta', data.url),
  ],
});

await send(receiptMail, { name: user.name, url }, { to: user.email, locale: ctx.locale });
```

`send` validates `data` through the mail's schema, renders, then enqueues `mail.send` through the
jobs facade — inside a transaction the job is STAGED on it, so a handler that rolls back after
sending mails nobody. It delivers inline only when `{ sync: true }` is passed or no job driver is
configured.

### The outbound transform

`setMailTransform(fn)` installs one app-level hook, run once per `send()` after render and before
the idempotency key is minted — so the key, the queue row and every retry carry its bytes, and a
job retry never re-runs it. It rewrites `{ subject, html, text }` (never recipients or headers) and
receives `{ mailName, to, idempotencyKey, locale }`, where `idempotencyKey` is the UNtransformed
key: key a tracking row on it and a re-called `send()` gets the same pixel id and dedupes. A throw
or a malformed result is `X_MAIL_TRANSFORM_FAILED` and nothing is sent. `setMailTransform(undefined)`
removes it; with none installed a send is byte-identical to before.

```ts
import { type MailRendered, type MailTransformMeta, setMailTransform } from '@ultimat3/mail';

declare const TRACKED: ReadonlySet<string>;
declare function addPixelAndWrapLinks(
  rendered: MailRendered,
  meta: MailTransformMeta,
): Promise<MailRendered>;

setMailTransform(async (rendered, meta) =>
  TRACKED.has(meta.mailName) ? await addPixelAndWrapLinks(rendered, meta) : rendered,
);
```

## Rules

| Rule | Why |
|---|---|
| `locale` is required by the **type** | a mail is read hours later; there is no ambient request locale to fall back to. `X_MAIL_LOCALE_MISSING` is the backstop for JS callers |
| An unresolved key is never sent | `send()` refuses a key the locale lacks, a catalog value still holding `⟦…⟧`, or a `{slot}` with no value (`X_MAIL_KEY_MISSING`, terminal), before the transform and the queue. `renderMessage()` keeps the `⟦…⟧` for a preview, and `renderMail()` reports it as `misses` (`TranslationMiss[]`, recorded by `@ultimat3/i18n`'s `recordingTranslator`). It reads what the renderer resolved, never the bytes: a `⟦` from data sends |
| One hand-off, observed | inline and queued sends both reach the transport through `deliverMail`: one `mail.deliver` client span and bus event (`{ transport, recipients, durationMs, error? }`) — a recipient COUNT, never an address |
| Text part is mandatory | HTML-only mail scores as spam and is unreadable to screen readers. Empty text ⇒ `X_MAIL_TEXT_MISSING` |
| Text is derived from blocks | never scraped out of the HTML, so the two parts cannot drift |
| Every string is a key | `mail.<id>.<slot>`; English lives in `src/catalog.ts` and app catalogs override it |
| Every colour is a token | `MAIL_TOKENS` in `layout.ts` holds light + dark hexes; templates never see a hex |
| Every date takes an IANA zone | `options.tz`, else `ctx.tz`, else `UTC` |
| No CR/LF in a header-bound field | checked in `renderMessage` and again in `sendMailJob`, so every driver refuses the same message (`X_MAIL_HEADER_INVALID`). `mime.ts` keeps its own gate for the headers the SMTP transport mints itself |
| One recipient rule on both paths | `to`, `cc`, `bcc` and `replyTo` are checked in `renderMessage` by the rule the SMTP envelope applies (`addressRefusal`), and the queue schema asks the same — so a display-form `Jane Doe <jane@x.test>` is accepted everywhere, and a control character or a non-ASCII mailbox is `X_MAIL_ADDRESS_INVALID` at the `send()` call site on every driver, never `queued: true` and then a worker's parse failure. `unsubscribeUrl` is `t.url` on both paths for the same reason |
| An address that is not one `local@domain` | is sent, and warned about once per mail and field, `fake.mail.recipient`, in production too: `''`, `ada`, two addresses in one string, in `to`, `cc`, `bcc` or `replyTo`. An SMTP `MAIL_FROM` with no domain is warned about when the driver is built. 34.0.0 refuses each with `X_MAIL_ADDRESS_INVALID`. The line names the mail and the field, never the address |
| No header line is longer than a server takes | a header folds at 78 columns, at 76 when it holds an RFC 2047 word, a long non-ASCII subject included. ASCII with nowhere to fold for 998 characters (RFC 5322's hard limit) is sent as encoded words |
| Address headers carry 7-bit phrases | `From`, `To`, `Cc` and `Reply-To` encode a non-ASCII display name as an RFC 2047 word and quote an ASCII one holding a special (`Doe, Jane` → `"Doe, Jane"`; a name you quoted yourself is unquoted before it is encoded), so the comma cannot split the list. `List-Unsubscribe` carries the url as the WHATWG serialiser writes it — punycode host, percent-encoded path and query |
| `unsubscribeUrl` is one-click, and one-click is the supported path | it emits `List-Unsubscribe: <url>` plus, for an `https:` url alone, `List-Unsubscribe-Post: List-Unsubscribe=One-Click` (RFC 8058), and the footer links the SAME url. Make that url one page that answers both: `GET` renders a confirm button and never unsubscribes (scanners prefetch), and `POST` — the mail client's one-click, or the button's own form — runs the action: `defineRoute({ render: 'ssr', …, post: 'unsubscribe' })` (`@ultimat3/render`) binds it, with the url's query (`?t=<token>`) merged into the input. `unsubscribeOneClick: false` drops the `-Post` line for a url that still cannot take a POST; it is the fallback, not the path |
| Sending is a job | `retry: { attempts: 5, backoff: 'exponential' }`, idempotency key `mail:<mailId>:<hash(recipients + rendered)>` — 128 bits, ASCII, under Resend's 256-character limit at any recipient count — or `(mailId, your key)` when you pass one (digested if it is not a short ASCII token) — a caller's key is scoped to its mail so two templates cannot dedupe each other away. A message carries no org, so a key that repeats across orgs (`invoice:42`) must hold the org: the second org's mail is dropped as a repeat of the first |

## Drivers

The boot installs one from the environment; an app swaps it with `mail:` in
`apps/<app>/runtime.ts` (`export const runtime = { mail: memoryMailDriver() }`). Asking for one
that was never installed is `X_MAIL_DRIVER_UNAVAILABLE`. A driver's author imports the
interface, `MailError`/`sendFailed` and the installer from `@ultimat3/mail/adapter` — never the
`.` barrel.

| Driver | Use | Behaviour |
|---|---|---|
| `memoryMailDriver({ clock? })` | dev, tests | retains messages; `outbox()` / `lastTo()` feed the `/_x` mail panel, ordered by `SentMail.at` — pass a `frozenClock()` to choose it |
| `logMailDriver()` | workers without credentials | one structured line per message through core's `logger`; bodies never logged |
| `unconfiguredMailDriver(env)` | a deploy that configured no transport | refuses every send with `X_MAIL_CREDENTIAL_MISSING`; delivers nothing and claims nothing |
| `smtpMailDriver({ url, from })` | prod | real ESMTP over `Bun.connect`: STARTTLS, `AUTH PLAIN`/`LOGIN`, quoted-printable MIME |
| `resendMailDriver({ apiKey, from })` | prod | one `POST /emails`, `Idempotency-Key` on every request |
| `sesMailDriver({ region, credentials, from })` | prod | one SES v2 `SendEmail` with the raw MIME, SigV4-signed, no SDK |

### Which one a boot installs

`selectMailDriver(env)` is the one answer, and `x dev` and `runRole` both call it. Nothing about
the app changes between environments; the credential does.

| env | driver |
|---|---|
| *(nothing set)*, `development` / `test` | `memoryMailDriver()` — caught, never sent |
| *(nothing set)*, `staging` / `production` | `unconfiguredMailDriver(...)` — every send is `X_MAIL_CREDENTIAL_MISSING` |
| `SMTP_URL` + `MAIL_FROM` | `smtpMailDriver(...)`, `MAIL_POOL_SIZE` and `MAIL_TIMEOUT_MS` (read/write deadline, default `30000`) optional |
| `RESEND_API_KEY` + `MAIL_FROM` | `resendMailDriver(...)` |
| `SES_REGION` + `SES_ACCESS_KEY_ID` + `SES_SECRET_ACCESS_KEY` + `MAIL_FROM` | `sesMailDriver(...)`; `SES_SESSION_TOKEN`, `SES_ENDPOINT`, `SES_CONFIGURATION_SET` optional |

**No credential outside development is a refusal, not the embedded default.** The memory driver
there answered `accepted` for mail that never left the process — password resets, receipts and
invitations all reported as sent, none delivered, no error anywhere. The refusal lands on the
**send**, not on the boot, so an app that sends no mail still deploys. Which environment this is
comes from core's `isLocal()` (`ULTIMATE_ENV`, else `NODE_ENV`, else `development`) — mail does not
own a second reading of it.

Both credentials at once is `X_CONFIG_INVALID` rather than a winner picked for you, and a
transport with no `MAIL_FROM` is refused at boot instead of on the first send. A host that is not
`x dev` calls `selectMailDriver` itself, or constructs a driver directly — `installMailDriver`
(`@ultimat3/mail/adapter`) is the only seam either way.

### SMTP

`smtps://user:pass@host:465` is implicit TLS; `smtp://host:587` starts in the clear and upgrades
with STARTTLS. Credentials are percent-decoded, so a password with `@` or `/` works.

| Rule | Why |
|---|---|
| A server offering no STARTTLS is refused | the message *and* the password would cross in the clear. `allowInsecure: true` is the explicit opt-out |
| A relay behind a private CA is trusted by `ca`, never by switching verification off | `smtpMailDriver({ url, from, ca })`: PEM root(s) that REPLACE the system roots for that server's handshake, implicit TLS and STARTTLS alike. STARTTLS is proved against a real SMTP server (Mailpit) by `mail-driver-conformance-smtp.live.test.ts` (`@ultimat3/testing`); implicit TLS against a real `Bun.listen` TLS listener by `smtp-implicit-tls-ca.test.ts`. Both refuse an unrelated root |
| Capabilities are re-read after STARTTLS | most servers only advertise `AUTH` once encrypted, and a cleartext EHLO can be stripped in flight |
| Any rejected recipient fails the send | delivering to three of four addresses and reporting success is the one outcome a caller cannot detect |
| `poolSize` (default 4) caps concurrent connections | a burst of sends queues instead of opening one socket each |
| `Bcc` never reaches a header | it travels in `RCPT TO` only |
| Every envelope address is gated for CR/LF | `MAIL FROM`/`RCPT TO` are built by interpolation, and `bcc` is the one address no header check ever sees. Refused (`X_MAIL_ADDRESS_INVALID`), never stripped — a rewritten address delivers somewhere else |
| The reported `id` is the `Message-ID` | an SMTP `250` carries nothing a caller could correlate |
| The `Message-ID` is stable per message | SMTP has no idempotency protocol, so it is the one identifier a receiving mailbox can collapse a retry on. A fresh token per attempt made a timeout past `DATA` a second email. It is a one-way **digest** of `mailIdempotencyKey`, never the key: the key holds the recipient list, and this header is visible to all of them |

### Resend

`RESEND_API_KEY` and a verified sending domain. Every request carries `Idempotency-Key:
mailIdempotencyKey(message)` — a job retry after a timeout hands Resend the identical message, and
that header is what makes it one email. 408/409/425/429 and 5xx are retryable (`isRetryableStatus`, `@ultimat3/core`); every other non-2xx
is a configuration problem that retrying cannot fix.

### SES

`POST https://email.<region>.amazonaws.com/v2/email/outbound-emails` with `Content.Raw` — the
MIME `mime.ts` builds — and the envelope in `Destination` (`Bcc` included, never a header).

| SES says | `error.retry` |
|---|---|
| `TooManyRequestsException`, `ThrottlingException`, `LimitExceededException` | `retryable` |
| `MessageRejected`, `SendingPausedException`, `AccountSuspendedException`, `MailFromDomainNotVerifiedException`, any auth failure, `NotFoundException` | `terminal` |
| anything else | core's `isRetryableStatus(status)` |

All `X_MAIL_SEND_FAILED`, each with its own `aws sesv2 …` fix. SES has no idempotency header: a
retry after a timeout SES had already accepted is a second email, as over SMTP.

### `retainMime`

```ts
import { sesMailDriver } from '@ultimat3/mail';

declare const env: Record<string, string>;
declare function saveAuditRow(row: unknown): Promise<void>;

export const driver = sesMailDriver({
  region: 'eu-west-1',
  credentials: { accessKeyId: env['SES_ACCESS_KEY_ID'] ?? '', secretAccessKey: env['SES_SECRET_ACCESS_KEY'] ?? '' },
  from: 'Postly <no-reply@postly.test>',
  retainMime: { maxBytes: 262_144, onRetained: (entry) => saveAuditRow(entry) },
});
```

SMTP and SES (the transports that build the MIME). The exact bytes handed to the provider, on
`SendResult.mime` and to `onRetained` — the durable half, because a queued send's result is not
persisted. Cap: default 256 KiB, at most 10 MiB; **over it only `{ kind: 'digest-only', sha256,
byteLength }` is kept, never a truncated message.** A throwing `onRetained` is logged
(`mail.retain_mime.failed`) and does not fail the send. `selectMailDriver(env, { retainMime })`
refuses it for Resend, which builds the MIME on its own side, and judges the cap BEFORE it picks a
transport — a cap over the ceiling is `X_CONFIG_INVALID` on every branch, memory included.
`retainMimeKey` names where the option was written in that refusal (`mail.retainMime` from an
`app.config.ts`); default `retainMime`.

### Delivery events

Imported from **`@ultimat3/mail/events`**, never the barrel: only a webhook route needs them, and every serving role loads `@ultimat3/mail` to send. One receiver per provider, its `receive(request)` mounted as a plain HTTP route through the `routes` runtime override (`apps/<app>/runtime.ts`) — not an `api/**/route.ts`, which is refused at registration (`X_ROUTE_FILE_INVALID`); each verifies, then normalises to
`DeliveryEvent` — `delivered` · `bounced` (`bounce: 'hard' | 'soft'`) · `complained` · `delayed`,
with `messageId` (= the sending driver's `SendResult.id`), `recipient`, `at`, `eventId` and `raw`.
One event per recipient; `(eventId, recipient)` is the dedupe key.

```ts
import { resendEventReceiver, sesEventReceiver } from '@ultimat3/mail/events';

declare const env: Record<string, string>;

export const ses = sesEventReceiver({ topicArns: [env['SES_EVENTS_TOPIC_ARN'] ?? ''] });
export const resend = resendEventReceiver({ secret: env['RESEND_WEBHOOK_SECRET'] ?? '' });
// const outcome = await ses.receive(request);  // { type: 'events' | 'ignored' | 'subscription', … }
```

| Receiver | Proves |
|---|---|
| `sesEventReceiver` | SNS: the topic is in `topicArns`, the cert URL is `https://sns.<topic region>.amazonaws.com/…pem`, `SignatureVersion` 1 (RSA-SHA1) or 2 (RSA-SHA256) over AWS's canonical string, `Timestamp` within `toleranceMs` (1 h). A `SubscriptionConfirmation` returns its `confirmUrl`; it is fetched only with `confirmSubscriptions: true` |
| `resendEventReceiver` | Svix (= Standard Webhooks under `svix-*` headers, verified by `@ultimat3/jobs`' `standardWebhooks`): HMAC-SHA256 over `svix-id.svix-timestamp.body` under the `whsec_` secret, constant-time, any `v1,` entry, within `toleranceMs` (5 min) |

### Inbound mail

`As of 2026-11-15`. Imported from **`@ultimat3/mail/inbound`**, never the barrel. `inboundMail()` is
a factory over jobs' `webhookReceiver()` (itself a factory over `job`): declaring it in
`defineApi({ jobs })` mounts its `POST` route. The door verifies the provider's signature over the
exact bytes, reads the envelope and queues a durable row; the job reads the raw MIME, parses it under
`limits`, stores the attachments and calls `handle` with ONE typed `InboundMessage`.

```ts
import { inboundMail, sesInbound } from '@ultimat3/mail/inbound';

declare const env: Record<string, string>;

export const supportInbox = inboundMail({
  name: 'support.inbound',
  path: '/hooks/mail/inbound',
  // A thunk, built on the first delivery: the worker and the scheduler import this too.
  provider: () => sesInbound({ topicArns: [env['SES_INBOUND_TOPIC_ARN'] ?? ''] }),
  tenant: 'none',
  handle: async ({ message }) => ({ from: message.from?.address, files: message.attachments.length }),
});
```

`provider` is a thunk, called on the first delivery and kept: a provider refuses a missing secret
when it is BUILT (`X_CONFIG_INVALID`), and a role that never receives must still boot. The door's
body ceiling is `maxBodyBytes` (default 1 MiB).

| Provider | Door proves | The job reads the MIME from |
|---|---|---|
| `sesInbound({ topicArns })` | SNS, through `sesEventReceiver` (one verifier); a `SubscriptionConfirmation` is that receiver's | the notification's `content` (receipt rule SNS action, `BASE64` or `UTF8`); none is `X_MAIL_INBOUND_MALFORMED` `content-missing` |
| `resendInbound({ secret, apiKey })` | Svix over the `email.received` body; any other type answers 200 and queues nothing | `GET /emails/receiving/:id` with the key, then `raw.download_url` WITHOUT it (a public dial) |

| `InboundMessage` field | |
|---|---|
| `eventId` | the provider's message id: the dedupe key, and the attachment folder (hashed) |
| `recipients` | from the provider's signed payload, never a header: SES's SMTP envelope (Bcc included); Resend's `to` (not documented as the envelope — route only on your receiving domain). `tenant(recipients)` picks the org |
| `from` · `to` · `cc` · `replyTo` | `{ address, name }`, RFC 2047 decoded; `address` is the addr-spec alone, without its comments or a source route |
| `subject` · `date` · `messageId` · `headers` | decoded; `headers` ordered, `Received` repeats |
| `text` · `html` | the inline bodies, charset-decoded. `html`, `filename` and `contentId` are sender-controlled and unsanitised: never render `html` on your origin |
| `attachments` | `stored: true` + `key`/`contentType`/`checksum`, or `stored: false` + `refusal` (storage's code, `X_MAIL_INBOUND_MALFORMED` for a part whose transfer encoding did not decode, `'verdict'` for an SES virus FAIL, or `'disabled'`) |
| `verdicts` | SES spam/virus/SPF/DKIM/DMARC, as SES spells them; deciding on them is the app's |

| Bound (`limits`) | Default | Over it |
|---|---|---|
| `maxBytes` · `maxParts` · `maxDepth` · `maxAttachments` · `maxHeaderBytes` | 10 MiB · 100 · 8 · 20 · 64 KiB | `X_MAIL_INBOUND_TOO_LARGE`, refused whole |

Attachments go through storage's `validateUpload` (size, allowlist, magic-byte sniff) and `put`, at
`<prefix>/<sha256(eventId)>/<index>` (`org/<id>/…` when tenanted), so a retry rewrites the same
keys. Default allowlist `INBOUND_ATTACHMENT_TYPES`: images, documents, `text/plain`, `text/csv` —
never HTML or SVG. A file the policy refuses, or one that does not decode, arrives `stored: false`;
the message still arrives. A part with no `Content-Type` that is a file is `application/octet-stream`.
`attachments: false` stores nothing. An SES virus verdict of `FAIL` stores none either (`refusal:
'verdict'`) unless `attachments: { keepOnVirusFail: true }`. Unscanned: run the app's `uploadScanner` over `key` if you
need a verdict.

## No framework mails

The package ships none (v31). Every mail is an app's own `defineMail`; `@ultimat3/auth` sends
`auth.<purpose>` templates whose words live in the app catalog. `registeredMails()` /
`registeredMailIds()` list what the app declared, and nothing else. Test-only:
`restoreMails(mails)` and `restoreLayouts([{ name, layout }])` make either registry exactly what
was read (`registeredMails()`, `registeredLayouts()` + `layoutFor()`) — the rerun seam's pair.

## Previews — `defineMail({ preview })`

`As of 2026-11-06`. Sample data a template is checked by, in every locale, with no flow triggered
and never production rows. A value is parsed by `input` at definition (`X_MAIL_PREVIEW_INVALID`);
`(locale) => data` is parsed at each render. `previewMail(id, { locale, tz? })` answers
`{ subject, html, text, misses }` and sends nothing; `x mail preview <id> [--locale] [--out]` is
it on the command line, and `x verify`'s `i18n` step renders every declared preview in every
locale, so a miss a `send` would refuse is red at the gate. No preview: `X_MAIL_PREVIEW_MISSING`.

## Every export

`src/index.ts`, `src/adapter.ts`, `src/events.ts`, `src/inbound.ts`, explicit. As of 2026-12.

| `@ultimat3/mail` | Exports |
|---|---|
| declare and send (`mail.ts`) | `defineMail(init)` · `send(mail, data, options)` · `renderMessage(mail, data, options)` (the `MailMessage` `send` would queue, nothing sent) · `MailInit` (`id`, `subject`, `input`, `template`, `layout?`, `preview?`) · `SendOptions` (`to`, `locale`, `tz?`, `cc?`, `bcc?`, `replyTo?`, `unsubscribeUrl?`, `unsubscribeOneClick?`, `idempotencyKey?`, `sync?`) · `MailDefinition` · `AnyMailDefinition` · `MailPreview` · `t` and `Infer`, `@ultimat3/schema`'s own |
| the registry (`mail.ts`) | `mailFor(id)` (`undefined` when undeclared) · `registeredMails()` · `registeredMailIds()` · test-only `resetMails()` · `restoreMails(mails)` |
| template (`blocks.ts`) | `blocks.heading` · `.paragraph` · `.button(key, href)` · `.link(key, href)` (an underlined text link, for the secondary way out) · `.callout(key, 'info' \| 'danger')` · `.detail(key, value)` · `.divider()` · `MailBlock` · `MailTemplate` · `TemplateArgs` (`{ data, t, locale, tz }`) · `CalloutTone` |
| render (`render.ts`, `html.ts`, `preview.ts`) | `renderMail(mail, data, options)` (`RenderedMail`: `subject`, `preheader`, `html`, `text`, `misses`) · `textOf(blocks, t)` · `safeMailHref(url)` (anything but `http:`, `https:`, `mailto:` is dropped) · `previewMail` · `previewableMailIds()` · `RenderableMail` · `RenderOptions` · `PreviewOptions` · `MailPreviewResult` |
| layout (`layout.ts`) | `registerLayout(name, layout)`, named by `defineMail({ layout })`; absent is the framework's `base` · `layoutFor(name)` · `registeredLayouts()` · `restoreLayouts` · `MAIL_TOKENS` · `token(name, scheme?)` (the hex) · `MailLayout` · `LayoutInput` · `LayoutRegistration` · `UnsubscribeSlot` · `MailToken` · `ColorScheme` |
| drivers | the six factories [above](#drivers) with `MemoryMailDriver` · `MemoryMailDriverOptions` · `SmtpDriverOptions` · `SmtpConnector` · `SmtpStream` · `ResendDriverOptions` · `SesDriverOptions` · `MailFetch` |
| the installed driver (`driver.ts`) | `mailDriver()` (throws `X_MAIL_DRIVER_UNAVAILABLE`) · `tryMailDriver()` · `isMemoryDriver` · `isUnconfiguredDriver` · `messageHeaders(message)` · `MailDriver` · `MailMessage` · `SendResult` · `SentMail` |
| selection (`driver-env.ts`) | `selectMailDriver(env, options?)` → `MailSelection` (`{ driver, detail }`; `detail` names the env key that chose) · `MailEnvironment` · `MailSelectOptions` |
| the queue (`job.ts`, `idempotency.ts`) | `sendMailJob` · `mailMessageSchema` · `mailIdempotencyKey(message)` · `mailMessageIdToken(message)` (its digest: the `Message-ID`'s local part) |
| gates | `assertHeaderSafe(message)` · `assertEnvelopeAddress(field, address)` · `EnvelopeAddressField` |
| transform (`transform.ts`) | `setMailTransform` · `MailTransform` · `MailTransformMeta` · `MailRendered` |
| MIME retention (`retain-mime.ts`) | `RetainMimeOptions` · `RetainedMime` · `RetainedMimeEntry` · `DEFAULT_RETAIN_MIME_MAX_BYTES` (262,144) · `RETAIN_MIME_CEILING_BYTES` (10,485,760) |
| words (`catalog.ts`) | `MAIL_CATALOG`: the `mail.*` keys the package ships, English |
| errors (`errors.ts`) | `MailError` · `MailErrorCode` · `MailErrorInit` · `SendStage` · `sendFailed` · `driverUnavailable` · `mailKeyMissing` · `DeliveryEvent`, the type alone |

| Subpath | Exports |
|---|---|
| `@ultimat3/mail/adapter` | `MailDriver` · `MailMessage` · `SendResult` · `installMailDriver` · `resetMailDriver` · `MailError` · `sendFailed` · `SendFailure` · `SendStage` |
| `@ultimat3/mail/events` | `sesEventReceiver` · `resendEventReceiver` · `SesEventReceiverOptions` · `ResendEventReceiverOptions` · `DeliveryReceiver` · `DeliveryOutcome` · `DeliveryEvent` · `DeliveryEventKind` · `DeliveryProvider` · `DeliveryRefusal` · `ResendRefusal` · `DeliveryShapeProblem` · `SnsCertificateFetch` · `DEFAULT_DELIVERY_BODY_LIMIT` (1 MiB) · `DEFAULT_SNS_TOLERANCE_MS` (1 h) · `DEFAULT_SVIX_TOLERANCE_MS` (5 min) · the refusal builders `deliveryEventInvalid`, `deliveryEventUnverified`, `deliveryProviderUnreachable` |
| `@ultimat3/mail/inbound` | `inboundMail` · `sesInbound` · `resendInbound` · `SesInboundOptions` · `ResendInboundOptions` · `InboundMailDefinition` · `InboundHandleArgs` · `InboundMessage` · `InboundAttachment` · `InboundAttachmentOptions` · `InboundAddress` · `InboundProvider` · `InboundProviderName` · `InboundDoor` · `InboundRow` · `INBOUND_ATTACHMENT_TYPES` · `DEFAULT_INBOUND_BODY_BYTES` (1 MiB) · `DEFAULT_INBOUND_PREFIX` (`inbound-mail`) · the parser alone: `parseMime(bytes, limits?)` · `ParsedMime` · `MimeAttachment` · `MimeLimits` · `DEFAULT_MIME_LIMITS` · `HeaderField` · `InboundLimit` · `InboundMalformation` |

## Errors

| Code | Fix |
|---|---|
| `X_MAIL_LOCALE_MISSING` | `send(mail, data, { to, locale: ctx.locale })` |
| `X_MAIL_TEMPLATE_UNKNOWN` | export a `defineMail({ id })` and import it (also raised for an unregistered layout) |
| `X_MAIL_DUPLICATE` | rename one of two `defineMail({ id })` declarations |
| `X_MAIL_KEY_MISSING` | `x i18n sync <locale>`, then translate `meta.keys`; pass the vars `meta.slots` names |
| `X_MAIL_TEXT_MISSING` | add a text-bearing block to the template |
| `X_MAIL_DRIVER_UNAVAILABLE` | `mail: memoryMailDriver()` in `apps/<app>/runtime.ts` — a wiring bug |
| `X_MAIL_CREDENTIAL_MISSING` | set `SMTP_URL` (or `RESEND_API_KEY`) and `MAIL_FROM` in the deployment — an operations one |
| `X_MAIL_HEADER_INVALID` | strip CR/LF from the interpolated value before it reaches a header |
| `X_MAIL_ADDRESS_INVALID` | a recipient may hold no control character, its mailbox no `<`/`>` and no non-ASCII byte (`meta.reason`); `Jane Doe <jane@x.test>` is fine |
| `X_MAIL_TRANSFORM_FAILED` | the `setMailTransform` hook threw or returned no `{ subject, html, text }` — fix the hook; the mail was not sent |
| `X_MAIL_EVENT_UNVERIFIED` | a delivery notification failed its signature check — `meta.reason` names which (`unsigned`, `signature`, `stale`, `topic`, `certificate-url`, `signature-version`); answer 401 |
| `X_MAIL_EVENT_INVALID` | authentic or not, the body is not the provider's notification shape (`meta.problem`); answer 400 |
| `X_MAIL_EVENT_PROVIDER_UNREACHABLE` | the SNS certificate or confirm URL did not answer; answer 503 so SNS redelivers |
| `X_MAIL_INBOUND_MALFORMED` | the message is not MIME the parser reads (`meta.problem`); terminal, the dead-letter row is the record — except `raw-unavailable`, which retries |
| `X_MAIL_INBOUND_TOO_LARGE` | the message crossed `limits.<meta.limit>`; raise it only for mail you expect |
| `X_MAIL_PREVIEW_INVALID` | make the declared `preview` parse under the mail's own `input` |
| `X_MAIL_PREVIEW_MISSING` | add `preview:` to that `defineMail`, then `x mail preview <id>` |
| `X_MAIL_SEND_FAILED` | the `cause` names the stage, the provider's status and whether a retry can help — and so does `error.retry`, which is what `sendMailJob` acts on: `terminal` dead-letters a 550 or a rejected credential at attempt 1 instead of sending it four more times |

### Error classes

Every error class `src/index.ts` exports, for `instanceof` inside one process. Across a wire or
a job boundary the class is gone and the `code` is what survives — match on that.

| Class | Code | Declared in |
|---|---|---|
| `MailError` | any `MailErrorCode` | `src/errors.ts` (the `X_MAIL_EVENT_*` factories export from `@ultimat3/mail/events`) |

## Commands

```bash
bun test ./packages/mail/
bun run --filter @ultimat3/mail typecheck
```
