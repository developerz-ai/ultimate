# @ultimat3/mail — agent notes

**Tier 4** (`scripts/lib/tiers.ts`). May import `core`, `schema`, `i18n`, `time`, `money`, `jobs`, `storage` (inbound attachments); never `auth`, `http`, `ui`, `render`. **Zero external deps** — no nodemailer, no MJML, no CSS library.

## Boundary

| File | Single responsibility |
|---|---|
| `mail.ts` | `defineMail`, the registry (`restoreMails`: test-only), `send` / `sendById` / `renderMessage` |
| `blocks.ts` | the template vocabulary: `MailBlock`, `blocks`, `MailTemplate`, `TemplateArgs` |
| `render.ts` | blocks → HTML **and** text, plus the layout call and the footer slots |
| `layout.ts` | `MAIL_TOKENS` (light + dark), the 600px table shell, layout registry (`restoreLayouts`: test-only) |
| `adapter.ts` | `@ultimat3/mail/adapter`: `installMailDriver` + reset, the `MailDriver` port, `MailError`/`sendFailed` — never on the `.` barrel; an app's line is `mail:` in `apps/<app>/runtime.ts` |
| `driver.ts` | `MailDriver` + memory/log/unconfigured + `resultFor` + the `installMailDriver` seam (on `./adapter`) |
| `driver-env.ts` | `selectMailDriver`: which transport an environment installs, and nothing else |
| `header-safety.ts` | `assertHeaderSafe`: the CR/LF gate on a `MailMessage`, so every driver refuses the same one |
| `driver-smtp.ts` | `smtpMailDriver`: `SMTP_URL` parsing, the pool ceiling, one send |
| `driver-resend.ts` | `resendMailDriver`: one `POST /emails`, status → retryable |
| `driver-ses.ts` | `sesMailDriver`: one SES v2 `SendEmail`, raw MIME, signed by core's `signAwsRequest` |
| `ses-failure.ts` | SES error TYPE → retry verdict + `fix:`; the status is the fallback |
| `retain-mime.ts` | `retainMime`: the exact MIME a transport handed its provider, capped, + the `onRetained` sink |
| `delivery-event.ts` | `DeliveryEvent` / `DeliveryOutcome`, the capped body read, the ISO instant |
| `delivery-event-errors.ts` | the three receiver refusals (`X_MAIL_EVENT_*`) |
| `sns-signature.ts` | SNS message verification: topic allow-list, pinned cert URL, canonical string, RSA v1/v2 |
| `sns-certificate-cache.ts` | the downloaded SNS certificates, bounded against forgery floods |
| `x509-spki.ts` | PEM → SPKI over core's `x509Spki` (Web Crypto imports no certificate) |
| `ses-event-receiver.ts` | `sesEventReceiver`: body → verify → normalise; SubscriptionConfirmation |
| `delivery-event-ses.ts` | SES notification JSON (`notificationType` or `eventType`) → events |
| `resend-signature.ts` | Svix verification: jobs' `standardWebhooks()` under `svix-*` names; Resend's id shape and refusal reasons |
| `resend-event-receiver.ts` | `resendEventReceiver` + the Resend payload → events |
| `events.ts` | the `@ultimat3/mail/events` subpath: the receivers, kept off the barrel |
| `inbound.ts` · `inbound-mail.ts` | `@ultimat3/mail/inbound` · `inboundMail()`, a factory over jobs' `webhookReceiver()` |
| `inbound-ses.ts` · `inbound-resend.ts` | the two providers: door (verify, then envelope → row) + the raw MIME for the job |
| `inbound-message.ts` · `inbound-date.ts` · `inbound-attachments.ts` · `inbound-types.ts` | row → `InboundMessage`; a zoneless `Date:` is UTC; attachments via storage's `validateUpload` + `put`; the shapes |
| `mime-parse*.ts` | the bounded inbound MIME parser (tree, decodes, headers, addresses, `X_MAIL_INBOUND_*`) |
| `smtp-client.ts` | the conversation: greeting → EHLO → STARTTLS → AUTH → envelope → DATA |
| `smtp-protocol.ts` | pure protocol: reply framing, capabilities, AUTH payloads, dot-stuffing |
| `smtp-socket.ts` | the one production `SmtpStream`, over `Bun.connect` |
| `mime.ts` | `MailMessage` → RFC 5322: header order, RFC 2047, folding, quoted-printable |
| `base64.ts` | base64 over UTF-8 bytes, shared by RFC 2047 and SMTP AUTH |
| `job.ts` | `sendMailJob` and the envelope schema |
| `deliver.ts` | `deliverMail`: the ONE hand-off to the transport, inline and queued — a `mail.deliver` client span and bus event, a recipient count, never an address |
| `transform.ts` | `setMailTransform`: the app's outbound hook, run once per `send()` before the key |
| `idempotency.ts` | `mailIdempotencyKey` — apart from `job.ts` because the transports need it too |
| `catalog.ts` | English source strings for `mail.*`. Data, not code |
| `html.ts` | escaping + `safeMailHref`. The only place that builds an attribute |

## Rules

- **The transform runs in `send()` only, AFTER render and BEFORE `mailIdempotencyKey`** (`As of
  2026-09-26`): the key, the queue row and every job retry carry the transformed bytes, and the job
  never re-runs it. Not in `renderMessage` (previews). It rewrites `subject`/`html`/`text` only; its
  result is re-checked by `assertHeaderSafe`; a throw or a malformed result is
  `X_MAIL_TRANSFORM_FAILED` and nothing is sent. None installed ⇒ the same object, byte-identical.

- **`send()` enqueues through `sendMailJob.enqueue(message)` — the facade under the handle's
  producer span and `job.enqueue` (`As of 2026-11-09`) — never `jobDriver().enqueue`** (`As of 2026-10-02`). The driver call published on the pool, autocommitted, so a handler that
  rolled back after `send()` still mailed — and under `{ retry }` each re-run could mail again.
  Through the facade an ambient transaction STAGES the row and the relay publishes it after COMMIT.
  `send-outbox.job.test.ts` proves a rollback delivers nothing, on the memory pair and on Postgres.
- **One recipient rule, inline and queued** (`As of 2026-10-02`). `addressRefusal`
  (`envelope-address.ts`) is `envelopeAddress`'s rule without the throw; `renderMessage` applies it
  to `to`/`cc`/`bcc`/`replyTo` after the header gate, and `mailMessageSchema` refines with it. It was
  `t.email` on the queue and nothing inline, so `Jane Doe <jane@x.test>` answered `queued: true` and
  the worker's parse refused the row. `unsubscribeUrl` is `t.url` on both paths for the same reason.
- **One mailbox rule at every place that reads an address** (`recipient-shape.ts`), proved on `ADDRESSES`; the rows 33.x warned of are refused.
- `X_MAIL_HEADER_INVALID` carries `meta.reason` (`line-break` | `non-ascii`) with a cause per
  reason; the non-ASCII mailbox refusal was raised with the line-break cause until 2026-10-02.
  `Reply-To` takes the `address` mode in `mime.ts` (encoded phrase, refused non-ASCII mailbox), and
  an ASCII phrase holding an RFC 5322 special other than `.` is quoted (`"Doe, Jane"`).
- `src/index.ts` re-exports `t` from `@ultimat3/schema` **verbatim**, so a `defineMail` file
  imports one package. Never wrap, spread or re-declare it: `t` delegates to `schemaProvider()` on
  every access, and a copy would freeze the provider at import time. `index.test.ts` asserts identity.
- `SendOptions.locale` is non-optional in the type. Never relax it, never default it.
- Text part is derived from blocks and must be non-empty (`X_MAIL_TEXT_MISSING`).
- No literal user-facing string in a template or `layout.ts` — keys only. The package ships no mails
  (v31 deleted the six framework ones); `catalog.ts` holds the footer keys alone.
- No hex outside `MAIL_TOKENS`. Base styling is inlined (clients strip `<style>`); dark mode is
  one `prefers-color-scheme` block keyed on short `data-x` role codes.
- Never format a date without `options.tz`. The `Date:` header is UTC, stated as `+0000`.
- **`timeoutMs` is refused at CONSTRUCTION, where `poolSize` already is, and its floor is 1**
  (`As of 2026-08-26`). `finiteCount('smtpMailDriver'|'resendMailDriver', 'timeoutMs', …, 1)`.
  Zero is not "no deadline" in either driver: the value goes straight to `AbortSignal.timeout` and
  to `setTimeout(fn, timeoutMs)`, both of which fire on the next tick, so `0` and `NaN` are the same
  failure — `setTimeout(fn, NaN)` IS `setTimeout(fn, 0)`. Resend's was the worse half: the signal is
  constructed INSIDE the `try` that wraps the fetch, so `AbortSignal.timeout(NaN)`'s bare
  `TypeError` was caught and reported as a RETRYABLE egress failure whose `fix:` said to curl the
  endpoint, and the queue retried a config error to the dead-letter table. `bun run finite-bounds`
  is the ratchet; the repair is recognised by the shape of the call.

- **Every "now" in this package comes from a `Clock`, `memoryMailDriver` included** (`As of
  2026-08-22`). It stamped `at: new Date()`, and `SentMail.at` is what `outbox()`, `lastTo()` and
  the `/_x` panel ORDER on — so the one fact a test most needs to state was the one it could only
  observe, and two sends inside one millisecond tied. `memoryMailDriver({ clock })`, the same
  options shape `@ultimat3/jobs`' identically-named driver takes; omitted, it is `systemClock`.
- New block kind: `MailBlock` + `blocks` + `htmlOf` + `textOf`, same commit.
- A transport failure is `sendFailed({ stage, status, retryable, fix })` — never a bare throw, and
  never a `retryable` guess. **`retryable` becomes the error's `retry` classification, and
  `X_MAIL_SEND_FAILED` is REGISTERED** (`registerErrorRetry`, `As of 2026-08`) — both halves, because
  `classifyThrown` honours a per-instance `terminal` only for a registered code. It rode in `meta`
  alone and nothing read it, so `sendMailJob` spent all five attempts on a 401 or a 550 hard bounce
  while its own `cause` said retrying cannot help. `errors.test.ts` asserts it through the QUEUE's
  `nextRetryForError`, never against the table.
  `stage` is the `SendStage` union in `errors.ts`; a new step goes there first.
  The transient set is 4xx over SMTP, and 408/409/425/429 + 5xx over HTTP — the HTTP half is
  `isRetryableStatus` in **`@ultimat3/core`** (`retryable-status.ts`), `As of 2026-08-23`, and is
  edited there. It was a private `RETRYABLE_STATUSES` in `driver-resend.ts` that was byte-identical
  to `packages/cache/src/purge-http.ts`'s, in two packages that cannot import each other — so one
  of the two was always going to be edited alone. Never restate it here.
  `driver-resend.test.ts`'s "every status maps to the same retryable verdict" pins the whole table
  through the driver, so the answer cannot move under this package without a failing test.
- A transport is selected from the environment by `selectMailDriver`, never from an `app.config.ts`
  field — nothing loads that file's contents at runtime, so a `mail:` config block would be a
  setting no boot could read. Two credentials at once is refused, not resolved: mail leaving by
  the wrong provider is not a failure anyone sees. The credential never reaches a printed string.
- **No credential is answered by the ENVIRONMENT, and outside development it REFUSES** (`As of
  2026-08`). It answered the memory driver everywhere, including production — so a deploy that
  configured no transport reported `accepted` for mail that never left the process, with no error
  anywhere. `unconfiguredMailDriver` rejects every send with `X_MAIL_CREDENTIAL_MISSING` instead.
  Three parts of that are decisions, not details. It is a **driver and not a boot refusal**, so an
  app that sends no mail still deploys and one that does fails on the path that needed the
  capability. `staging` refuses too, because staging exists to fail the way production fails —
  which is `isLocal()`'s own rule, read from **core** rather than restated here, so mail and storage
  cannot disagree about which deploy this is. And it is its **own code**: `X_MAIL_DRIVER_UNAVAILABLE`
  is a developer who installed no driver, this is an operator who set no variable, and one
  code for two audiences is a `fix:` that is wrong half the time.
- **The CR/LF header rule is a property of the MESSAGE, checked at `renderMessage` and again in
  `sendMailJob`** (`As of 2026-08`). `mime.ts` held the only copy, so a subject an SMTP deploy
  refused was accepted by memory in dev and by Resend in staging — the same app, three answers.
  `mime.ts` keeps its gate and is not redundant: it also covers `From`, `Date` and `Message-ID`,
  which the transport mints and no message-level check can see. The job's copy exists because a
  queue row is not necessarily one this process rendered, and `mailMessageSchema` proves a payload's
  SHAPE only. A driver reached DIRECTLY through `mailDriver().send(handBuilt)` is off that path —
  `assertHeaderSafe` is exported for a custom driver that wants the same gate.
- **The SMTP `Message-ID` is content-derived, so every attempt of one send presents the same one**
  (`As of 2026-08`). It was a fresh `nanoid` per attempt, and a send that times out after `DATA` is
  classified retryable — so the retry was a second email to every mailbox that would otherwise have
  collapsed it, while `SendResult.idempotencyKey` claimed one message on both transports. This
  narrows the gap and cannot close it: SMTP has no idempotency protocol, so the header is an
  opportunity for the receiving side and never a guarantee, where Resend's `Idempotency-Key` is
  enforced by the provider. That asymmetry is a transport DIFFERENCE and is pinned as one.
  `mailMessageIdToken` is a one-way digest of `mailIdempotencyKey`, never the key itself: the key
  holds the recipient list, bcc included, and a `Message-ID` is visible to all of them.
- **A private root is `smtpMailDriver({ ca })`**, never verification off; unset, the dial is
  unchanged. Real STARTTLS + AUTH: `mail-driver-conformance-smtp.live.test.ts` (testing), Mailpit.
- **`mailDriverConformance` (`@ultimat3/testing/conformance`) asks every driver one contract.**
  memory and log in `mail-driver-conformance.test.ts`; smtp, resend and ses run for real over fake
  wires in `mail-driver-conformance-transports.test.ts`, which also pins the wire facts the port
  cannot ask: `send()` refuses a header break before any transport dials, a retry carries one
  identity, the `Message-ID` is a digest of the key. A driver of your own:
  `behavesLike(mailDriverConformance, () => yours)`.
- **`assertHeaderSafe` gates the ADDRESS LISTS too — `to` and `cc`** (`As of 2026-08-23`). It
  checked `subject` and `Object.entries(messageHeaders(message))`, and `messageHeaders` emits only
  `Auto-Submitted`, `Reply-To` and the two `List-Unsubscribe` lines — while `to` and `cc` become
  `To:` and `Cc:` in `mime.ts` and went through neither gate. `renderMessage` ACCEPTED
  `to: ['victim@x.test\r\nBcc: attacker@evil.test']` and `SendResult.accepted` handed it back;
  SMTP refuses it one layer down (`envelope-address.ts`), the memory driver and Resend do not.
  Exactly the three-answers split this rule was lifted out of `mime.ts` to close.
- **`registerLayout` refuses a second claim on a name** (`X_MAIL_DUPLICATE`, `mailLayoutDuplicate`).
  `layouts.set` answered whichever registration ran LAST, `base` included, so a dependency that
  registered `base` silently re-shelled every mail with no error anywhere and nothing to
  grep for. `defineMail` refuses a duplicate id one file over for the identical reason, and
  `@ultimat3/mcp`'s `ResourceRegistry.register` states the general rule. **Breaking for an app that
  registered one name twice** — the old behaviour was pinned by a test called "last writer wins",
  which is what kept it.
- `Bcc` is an envelope field. It reaches `RCPT TO` and Resend's body, never a header — so
  `assertHeaderSafe` deliberately does NOT check it and `envelope-address.ts` does. Two wire
  formats, one gate each; naming a `Bcc` header in a refusal would name one no message has.
- **The envelope gate NORMALISES one thing, and the order is the security property** (`As of
  2026-09`). `Jane Doe <jane@x.test>` is the ordinary RFC 5322 display form — the `To:` header
  carries it verbatim and the resend, memory and log drivers accept it — while `RCPT TO:` takes an
  addr-spec, so SMTP alone refused it `X_MAIL_ADDRESS_INVALID` for the angle brackets the display
  form is made of. `envelopeAddress(field, address)` in `envelope-address.ts` is the one repair,
  called by `smtpDeliver` for BOTH halves (never a second copy in `driver-smtp.ts`): control
  characters are refused on the RAW value **before** the phrase is stripped, because
  `ops@x.test\r\nRCPT TO:<attacker@evil.test>` strips down to a clean-looking mailbox — a
  strip-then-check turns the injection into a delivery to the attacker.
- **`From`, `To` and `Cc` encode the display PHRASE, never the list** (`As of 2026-09`). `Subject`
  was RFC 2047 encoded and the address headers were not, so `José Muñoz <jose@x.test>` went on the
  wire as 8-bit UTF-8 in a session `smtp-protocol.ts` never negotiates SMTPUTF8 for. `mime.ts`'s
  `encodeAddressPhrase` splits on the trailing `<addr-spec>` — the same regex `addressSpec` uses —
  encodes the phrase and copies the mailbox through: encoding the whole list would base64 the
  commas and brackets that make it an address list. The `header()` gate still runs on the RAW
  value, and an ARRAY is checked element by element before it is joined, so a CRLF in a display
  name is still `X_MAIL_HEADER_INVALID` rather than hidden inside an encoded word. An ASCII list is
  byte-identical to before.
- **A non-ASCII MAILBOX is refused, at both gates** (`As of 2026-09-06`). RFC 2047 encoded words
  are legal in a display phrase and nowhere else, so `encodeAddressPhrase` has no encoding for the
  addr-spec — and SMTPUTF8 (RFC 6531), which is what makes a raw UTF-8 mailbox legal, is negotiated
  by nothing in this package. Sending it anyway writes 8-bit octets into `To:` and into
  `MAIL FROM:<…>` beside it, and reports the server's rejection as a TRANSPORT failure after the
  envelope is half written. `hasNonAsciiAddrSpec` (`mime.ts`, the module that owns the addr-spec)
  is the one predicate; `buildMimeMessage` raises `X_MAIL_HEADER_INVALID` and `envelopeAddress`
  raises `X_MAIL_ADDRESS_INVALID` with `meta.reason: 'non-ascii'` — two wire formats, one check
  each, and two reasons on one code so a `cause` is never wrong half the time. The PHRASE still
  travels: `José Muñoz <jose@x.test>` is unchanged.
- Recipient addresses stay out of logs and out of error text we write ourselves; the server's own
  reply is passed through verbatim, and that is where the refused address comes from.
- Every header value is checked for CR/LF (`X_MAIL_HEADER_INVALID`) before folding — interpolated
  data reaches `Subject`, and a break there injects headers. Refuse it, never strip it.
- Every ENVELOPE address is checked the same way and separately (`X_MAIL_ADDRESS_INVALID`,
  `envelope-address.ts`, called by `smtpDeliver`). Two wire formats, one gate each: `bcc` is not a
  header, so the header gate never sees it, and on the inline send path no schema did either until
  `renderMessage` took `addressRefusal` (2026-10-02) — a `bcc` of
  `ops@x.test\r\nRCPT TO:<evil@y.test>` relayed mail over the app's own authenticated connection.
  The refused set is control characters plus `<` and `>`; a space is deliberately allowed (quoted
  local-parts). Non-ASCII in the MAILBOX is refused too, and by this package: SMTPUTF8 (RFC 6531)
  is what makes a UTF-8 addr-spec legal and `smtp-client.ts` negotiates none.

- **SES maps the error TYPE, not the status** (`As of 2026-10-06`, `ses-failure.ts`). `MessageRejected`,
  `SendingPausedException` and a bad request are all 400: only throttling (`TooManyRequestsException`,
  `ThrottlingException`, `Throttling`, `LimitExceededException`) is retryable; rejected, paused /
  suspended, unverified MAIL FROM, every auth failure and a missing configuration set are terminal.
  An unknown type falls back to core's `isRetryableStatus`. All of it is `X_MAIL_SEND_FAILED`
  (`driver: 'ses'`) — no SES-specific code. SES has NO idempotency header and rewrites
  `Message-ID`, so a retry after a timeout SES had accepted is a second email: SMTP's gap, pinned
  as such. `Destination` is always sent, because `Bcc` is never a header.
- **`retainMime` is the bytes this process handed the provider, never a truncation** (`As of
  2026-10-06`). SMTP and SES only — Resend builds MIME on its side, so `selectMailDriver(env,
  { retainMime })` REFUSES it for Resend rather than keeping nothing. Default cap 256 KiB, ceiling
  10 MiB; over the cap `kind: 'digest-only'` keeps sha256 + length and drops the bytes. It rides on
  `SendResult.mime` (the inline caller) AND goes to `onRetained` (the durable half: a queued send's
  result is the job's return value, which the queue does not persist). A throwing sink is logged,
  never a send failure — the mail already left, and failing would have the job send it again.
- **The receivers live behind `@ultimat3/mail/events` (`src/events.ts`), never `src/index.ts`**
  (`As of 2026-10-06`). Every serving role evaluates the barrel through serve-graph, and only a
  webhook route needs SNS/Svix verification; the barrel keeps the `DeliveryEvent` types, type-only.
- **A delivery notification is verified BEFORE it is parsed, and every refusal is coded.**
  `X_MAIL_EVENT_UNVERIFIED` (401, `meta.reason`), `X_MAIL_EVENT_INVALID` (400, `meta.problem`),
  `X_MAIL_EVENT_PROVIDER_UNREACHABLE` (503, so SNS redelivers). SNS order: envelope shape → topic
  in `topicArns` (any AWS account can make SNS sign for ITS topic, so the allow-list is the
  authentication, and it runs before any fetch) → cert URL exactly `https://sns.<topic region>.amazonaws.com/…pem`
  → `SignatureVersion` 1 (SHA-1) or 2 (SHA-256) → signature → the clock. Svix: headers → mac
  (`timingSafeEqual`, every `v1,` entry, no early exit) → window. "stale" therefore always means
  authentic. A SubscriptionConfirmation's URL is returned and fetched only with
  `confirmSubscriptions: true`, pinned the same way, never following a redirect.
- **A pinned certificate URL is reached BEFORE any signature, so its download is bounded**
  (`As of 2026-10-06`, `sns-certificate-cache.ts`). An allowed topic ARN is no secret, so a forger
  can name a fresh `SimpleNotificationService-<32 hex>.pem` per request (the only path accepted,
  as AWS publishes it). LRU of 8 verified certificates (a hit refreshes, so the one in use is never
  evicted by a flood); a failed URL is answered from memory for 5 min; at most 2 downloads in
  flight, beyond that `X_MAIL_EVENT_PROVIDER_UNREACHABLE` (503); identical lookups share one promise.
- The SNS test key and its X.509 certificate are generated per run (`delivery-event-fixture.ts`);
  no private key is committed. The DER was checked once against openssl (`openssl verify`, and
  `openssl x509 -pubkey` gave the SPKI `x509-spki.ts` extracts).
- **`send()` refuses on the renderer's record, never on the bytes** (`X_MAIL_KEY_MISSING`, terminal, before the transform). A `⟦` may be user data. `recordingTranslator` (`@ultimat3/i18n`) selects through `selectMessageKey`, the selector `t()` uses, because `has()` says yes for a plural family read without a `count`, where `t()` renders `⟦key⟧`. A catalog value that is a marker is a miss: it is what `x i18n sync` seeds, so the refusal's fix must not turn it into a delivery. Templates get the recording `t` too. `renderMessage` drops `misses` (previews show the brackets); nothing on `MailMessage` carries them.

- **Inbound mail verifies with the delivery receivers' verifiers, never a copy** (`As of 2026-11-15`):
  SES's door IS `sesEventReceiver.receive` (signature + subscription protocol), then the same bytes
  are read for `Message`; Resend's is `verifySvix`. A forgery is `X_MAIL_EVENT_UNVERIFIED`. The job
  parses the MIME, never the door; every parse/bound refusal is `X_MAIL_INBOUND_MALFORMED`/`_TOO_LARGE`.
- **The inbound parser is linear in sender bytes**: scan by index, never a regex with overlapping or
  lookahead-retried quantifiers over a sender's value. `mime-parse-redos.test.ts` holds each shape
  that was quadratic or exponential (50 KB of spaces froze a worker 11 s) to a time bound.

## Commands

```bash
bun test ./packages/mail/
bun run --filter @ultimat3/mail typecheck
```

Gotchas:
- The registry erases `I` (`AnyMailDefinition`); `sendById` holds the package's only cast.
- No job driver configured ⇒ `send` delivers inline rather than dropping the message.
- Tests must not call `resetMails()` — template registration is module-level and shared. Take a
  test's own mails back with `restoreMails(held)` (`mail-registry.test.ts`).
- `driver-smtp.test.ts` runs a real `Bun.listen` SMTP server on loopback. The sealed test network
  covers `fetch` only, so this is allowed — and it is the only proof the socket, the chunk queue
  and the reply framing agree. Resend tests inject `options.fetch`; never unseal.
