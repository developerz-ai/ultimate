# @ultimat3/storage 🗄️

Named disks. **Call sites name a disk, never a driver.**

`bun add @ultimat3/storage` · guide: [Storage And Uploads](https://github.com/developerz-ai/ultimate/wiki/Storage-And-Uploads)

```ts
import { defineStorage, disk, localDriver, s3Driver, scopedKey } from '@ultimat3/storage';

declare const orgId: string;
declare const bytes: Uint8Array;

defineStorage({
  disks: {
    uploads: localDriver({ root: '.storage/uploads' }),
    media: s3Driver({ bucket: 'media', endpoint: process.env['S3_ENDPOINT'], forcePathStyle: true }),
  },
  default: 'uploads', // omit and the first disk wins
  shared: { media: ['brand/'] }, // the only un-scoped keys /_storage and /media serve (27.0.0)
});

await disk('media').put(scopedKey(orgId, 'avatars', 'a.png'), bytes, { contentType: 'image/png' });
```

Swapping `local` for `s3` in `app.config.ts` changes no call site. `x dev` needs no S3 server.

`shared` is per disk, whole segments ending in `/`, never inside `org/` (`X_CONFIG_INVALID` at
boot). A key outside every `org/<id>/` prefix and every shared prefix is refused by the served
read routes with `X_STORAGE_KEY_UNSHARED` (404); `storage.isShared(disk, key)` is the question.

## Drivers

| Driver | Backing | For | Signed URLs |
|---|---|---|---|
| `localDriver` | `Bun.file`/`Bun.write`, one root dir | dev, tests, single-node | HMAC + dev route |
| `s3Driver` | `Bun.s3`, plus core's `signAwsRequest` over `fetch` for the requests Bun has no option for | prod: any S3-compatible endpoint — AWS, R2, a self-hosted gateway | provider presign |
| `memoryStorageDriver` | a `Map` in this process | a TEST's disk — never a deployment's: a restart is every object gone | HMAC, the local disk's own |

`memoryStorageDriver()` is what a suite holds instead of a temp directory or a hand-written fake: it
answers every method `localDriver` does, refuses what it refuses (an unsafe key, a wrong checksum,
a body past `maxPutBytes`, `serverSideEncryption`), and signs under the same rule — the published
development key in `development` and `test` only. `objects()` hands back a COPY of every stored
object's bytes by key, for the assertion a test makes about the bucket itself.

```ts
import { afterEach, beforeEach } from 'bun:test';
import { defineStorage, disk, memoryStorageDriver, resetStorage } from '@ultimat3/storage';

// A fresh driver per test: `resetStorage()` forgets the REGISTRY, never a driver's objects, so a
// driver held across tests carries every earlier test's writes.
let sessions = memoryStorageDriver();
beforeEach(() => {
  sessions = memoryStorageDriver();
  defineStorage({ disks: { sessions } });
});
afterEach(() => resetStorage());

await disk('sessions').put('org/o1/session.json', new TextEncoder().encode('{"sealed":"x1.…"}'));
const stored = [...sessions.objects().values()].map((bytes) => new TextDecoder().decode(bytes));
```

Server-side only, like both other drivers: nothing an island imports reaches it.

Every call on a disk `defineStorage` resolves is a `storage.<verb>` event on `@ultimat3/core`'s instrumentation bus (`put`, `get`, `stat`, `copy`, `delete`, `list`; `{ disk, key, bytes?, durationMs, error? }`), and each change its `multipart` capability makes to an upload session is `storage.multipart` with `op` `create` · `part` · `complete` · `abort` (signing a part URL and listing parts are not events) inside a `storage.<verb>` client span. `disk()` hands out that instrumented view, so it is not `===` the driver you declared — compare `.name`. A driver you hold directly reports nothing. A method patched in a test — assigned on the disk, or `spyOn(driver, 'put')` on the driver you declared — runs on the next call and is still reported. `spyOn(disk, …)` does nothing: Bun's `spyOn` never writes through a Proxy (as of bun 1.4.4), so spy on the driver.

`region` is what requests are signed for. R2 uses `auto` when no region is configured. A gateway
that expects another region refuses the first write, list or delete with `X_CONFIG_INVALID`, and
the fix names the `S3_REGION` to set.

`copy(from, to)` is on the contract so a promotion is not a download-and-reupload:
`promoteAttachment` used to `get()` the whole object into the app and `put()` it back, a gigabyte
through the pod to rename a 500MB attachment. `localDriver` does a real file copy; `s3Driver` sends
one signed `CopyObject` (directive COPY), so the bytes never leave the provider and the source's
type, `cacheControl` and `metadata` travel, as on local and memory. Past CopyObject's 5 GiB ceiling
it is a multipart `UploadPartCopy` (512 MiB parts, grown past 10,000), every part pinned to the
revision a HEAD read, carrying the same headers, aborted on any failure. Both arguments go through
`assertSafeKey`. `copy(key, key)` answers the object as it is, on every disk. `{ ifAbsent: true }`
copies only onto a key that holds nothing, `X_STORAGE_OBJECT_CHANGED` otherwise: of two at once one
lands. s3 decides it (`If-None-Match: *`, and R2's own header); past 5 GiB, on a provider that refuses
the condition, and between two processes on a local disk it is a look before the write.

One S3 driver covers all three backends — the difference is `endpoint` + `forcePathStyle`.
Credentials are **env var NAMES** (`accessKeyIdEnv`, default `S3_ACCESS_KEY_ID`), never
literals: a key in `app.config.ts` is a key in git. Missing ones throw `X_ENV_MISSING`.
Endpoint, region and session token resolve ONCE for both transports, as Bun reads them: the
option, then `S3_ENDPOINT`/`AWS_ENDPOINT`, `S3_REGION`/`AWS_REGION`,
`S3_SESSION_TOKEN`/`AWS_SESSION_TOKEN` (or the one `sessionTokenEnv` names), from
`s3Driver({ env })` or `process.env`. When no region is configured, both transports infer it from a
legacy AWS regional host such as `s3-eu-west-2.amazonaws.com`.
With `forcePathStyle: false` both transports address
`<bucket>.<endpoint host>` — or the endpoint as given when its host already starts with
`<bucket>.` (`https://media.acct.r2.cloudflarestorage.com`), never the bucket twice.
`s3Driver({ fetch, clock })` inject the signed path's transport and its clock (tests; default the
global `fetch` and `systemClock`); `S3FetchLike` is the shape. The signed path sends through the
app-wide egress proxy (`outbound.proxy`; `init.proxy`), an endpoint on loopback or an
`outbound.direct` host excepted. `Bun.S3Client`'s plain calls do not: it takes no proxy option and
honours only the process-wide `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` (measured, Bun 1.4.4).
`localDriver` keeps content type, etag, `cacheControl` and `metadata` in a `<root>/.meta/`
sidecar so `get()`/`list()` round-trip everything `put()` was handed; sidecars never appear in
`list()`. `s3Driver` STORES both — a `put()` carrying `cacheControl`, `metadata`, `retention` or
`legalHold` goes past the Bun client as one SigV4-signed PUT (`x-amz-meta-*`, `Cache-Control`,
`Content-MD5`), against the same endpoint, region and credentials — and `stat()` and `get()` read
both back (`As of 2026-12-29`), `stat()` in one signed HEAD. A header name has no case, so s3 answers a
metadata name in lower case: write it so. A plain `put()` stays on the Bun client.

**What an s3 disk answers is what it stores** (`As of 2026-12-29`). A presigned PUT does not sign
`Content-Encoding`, so the uploader chooses it, and Bun's `fetch` and S3 client both inflate such a
body: 193 bytes came back as 128 MiB, past `maxGetBytes`. Every body read is now a signed GET that
decodes nothing, so `get()`, `stream()` and `streamRange()` answer the stored bytes, and
`promoteAttachment` refuses a coded image by them. An object another tool stored with
`Content-Encoding: gzip` therefore reads as gzip: `Bun.gunzipSync(bytes)`.
 A metadata name must be a header token and every value printable
ASCII (`X_INVARIANT` otherwise): S3 carries them as headers. The local and memory disks keep any
string and warn once per field, in production too (`fake.storage.metadata`, `As of 2026-12-24`):
34.0.0 refuses it on every disk. Write `encodeURIComponent(value)`, read `decodeURIComponent(value)`.

**The local disk writes an object by rename, in an order no crash can make lie.** An object there
is two files, so a `put()` or `copy()` stages bytes, sidecar and a *pending marker* (the new etag)
under `<root>/.meta/.tmp/` and then: renames the marker to `.meta/<key>.json.pending`, renames the
sidecar, renames the bytes, removes the marker. What a reader sees if the process dies:

| Died before | Fresh key | Overwrite |
|---|---|---|
| the marker or the sidecar rename | absent | the previous object, whole |
| the bytes rename | absent (a sidecar alone is no object) | the previous BYTES; `get`/`stat` answer `application/octet-stream` and the bytes' own etag, `list` no type and `etag: ''` — never the new type |
| clearing the marker | the new object to `get`/`stat` (re-checked against the bytes); `list` reports it untyped until the next put | same |

No row serves a content type or an etag the bytes were not checked against. A marker that
cannot be cleared after the renames landed is not a failed put — the object is committed and the
last row is what it leaves. `stat()`, `list()` and a copy's source read queue behind the key's
writer exactly as `get()` does. Writers and `get()` of
ONE key are also serialised inside a process, so two concurrent puts cannot interleave; across
processes the marker is what covers the window. `stream()` hands back bytes with no metadata and
checks nothing. The layout is otherwise unchanged — an existing root needs no migration.

**A refused write is coded.** `EACCES`, `ENOSPC`, `EROFS` or a root that is a file on the local
disk, and a provider's refused PUT on s3, are `X_STORAGE_PUT_FAILED` from `put()` and `copy()`,
with the errno or provider code in the cause. **A write that got no answer is not a refusal**: s3
looks at the key, and `put()` or `copy()` resolves when it holds what was sent, else it is
`X_STORAGE_WRITE_OUTCOME_UNKNOWN`. Nothing is sent again. Before you do, compare `disk.stat(key)`
with `meta.sentSize` and `meta.sentEtag`: another object there may be a newer one. `put()` options are held to their types first
(`assertPutOptions`: string `contentType`/`cacheControl`, a plain object of strings for
`metadata`, `X_INVARIANT` otherwise) on all three drivers. A refused READ is `X_STORAGE_READ_FAILED` the same
way, and on the local disk too, by every read: a directory this process may not enter is a refusal, never
`exists()` false or `X_STORAGE_NOT_FOUND`. A sidecar it may not read is one as well, so a lock nobody can
read still refuses the `delete()`. `contentType: ''` (a browser's `File` of no known type) is
`application/octet-stream` on every disk. On s3 a plain `put()` of text or JSON is stored, and reads back, with
the `;charset=utf-8` Bun adds: a browser that opens it from the bucket reads its letters by it. No driver method leaves with a bare throw for a wrong-typed argument either: a key that is not
a string is `X_STORAGE_PATH_UNSAFE`, a body that is not bytes, a `Blob` or a stream and a
non-string `list()` prefix or cursor are `X_INVARIANT` (`driver-read-failed.test.ts` sweeps every
method on every disk). The one thing no code can cover is a `stream()` that fails after it was
handed back: that is the stream's own error.

**A key cannot be another key's path on the local disk — or on the memory disk standing in for
it.** A POSIX path is a file or a directory: `put('a')` then `put('a/b')` — or the reverse, a
`copy()` onto either, or `a` beside `a.json/b`, which collide in the sidecar tree — is
`X_STORAGE_KEY_CONFLICT`, refused before a byte moves, where it used to be a bare `ENOTDIR` /
`EISDIR`. Its `fix` names the disk as `defineStorage` registered it, not the driver kind.
`memoryStorageDriver` refuses the same keys with the same `blocking` (a suite on it stands in for
`x dev`'s disk); `s3Driver` holds both. `driver-local-memory-parity.test.ts` holds local and memory
to one answer, `driver-contract.test.ts` pins the s3 divergence. `delete()` of a key that is only
another key's directory (`delete('c')` beside `c/d`) is deleting an absent key: not an error, and
nothing beneath it is touched.

`stat(key)` answers what a read would — size, type, etag, age — **without the bytes**, and
`undefined` for nothing there. It is a required `StorageDriver` method: `promoteAttachment` measures
with it, and a driver that cannot measure does not compile.

`lastModified` is **optional** on a listing entry and on a `StorageObject`: absent when the
provider reported none, never epoch 0 — which `sweepOrphans` read as "older than any window" and
deleted. A reader that needs an age handles `undefined`; the sweep spares it. On the local and
memory disks it is the write's instant on the disk's injected `clock`: what `put()`/`copy()`
returned is what every later `stat`/`get`/`list` reports (the local disk records it in the
sidecar; an object written before that, or with no trusted sidecar, reports the file's mtime).

**`StorageListEntry.contentType` is optional; `StorageObject.contentType` is not.** S3's
`ListObjectsV2` returns no Content-Type, so a listed s3 object simply has none — reading the real
value would cost one `HeadObject` per row, which is what `list()` exists to avoid. It used to
report `application/octet-stream`, indistinguishable from an object that really is one, while the
local driver read the truth out of its sidecar: a caller filtering a listing by content type got
everything on `local` and nothing on `s3`. `get()` always answers a full `StorageObject`.

The etag follows the same rule: a listed object with no sidecar reports `etag: ''`, because
answering otherwise means reading and hashing the whole object — which is what the local `list()`
used to do, once per sidecar-less row, sequentially. `get()` hashes out of bytes it already holds.

**A listing returns every key the key rules allow**, dot-prefixed segments included
(`.hidden.txt`, `org/o1/pending/.x.png`) — the local glob was blind to them until 2026-08, so a
disk answered `exists()` true and `list()` nothing for the same object. **`limit` is a positive
integer or a refusal** (`X_INVARIANT`, at the `ListOptions` seam): `limit: 0` used to read back as
a complete, empty page on the local disk and as `maxKeys: 0` on s3.

**A listing may run while others write and delete.** An object nobody touches is on exactly
one page of it; one written or deleted meanwhile may be on it or not. The local disk refuses a
listing it cannot read a part of (`X_STORAGE_LIST_FAILED`) and never answers a shorter one. An object
that is REPLACED while its directory is read can be missing from that one listing on Linux's `tmpfs`,
in a directory of thousands: 5,000 files showed it, 50 did not, and ext4 never did.

**A listing is core's ONE `Page`** — `Page<StorageListEntry>`, the shape an entity `findMany` and
a query `.page()` answer: `{ rows, nextCursor, hasMore }`, `nextCursor` a string exactly when
`hasMore` is true. The cursor exists only when another object does — the local and memory disks
look one key past the page, s3 reads `IsTruncated` and takes `NextContinuationToken` — so a full
last page answers `hasMore: false`, never a cursor to an empty page. `cursor: null` is the first
page, so a walk threads `nextCursor` straight back:

```ts
import type { Page } from '@ultimat3/core';
import { disk, type StorageListEntry } from '@ultimat3/storage';

const keys: string[] = [];
let cursor: string | null = null;
do {
  const page: Page<StorageListEntry> = await disk('uploads').list({ prefix: 'org/o1/', cursor });
  keys.push(...page.rows.map((object) => object.key));
  cursor = page.nextCursor;
} while (cursor !== null);
```

Before 25.0.0 it was `ListPage { objects, truncated, cursor? }`, its own shape beside core's.

### Writing a driver: `@ultimat3/storage/adapter`

`StorageDriver`, the shapes it reads and answers, the error factories a driver raises
(`objectNotFound`, `putFailed`, `readFailed`, …) and the helpers every driver refuses with the same
way (`assertPutOptions`, `toBytes`, `resolveListLimit`, `etagOf`). Hand one to the boot as
`storage: myDriver()` in `apps/web/runtime.ts`: it becomes the default disk, registered under the
driver's `name`, in place of the `S3_ENDPOINT`/embedded-disk decision (31.0 — the field took a whole
`Storage` before). Several disks stay the app's `defineStorage()`. The suite is
`@ultimat3/testing/conformance`'s `storageDriverConformance`.

## `put()` is for objects that fit in memory

`put()` buffers the whole body — size and checksum have to be known before the object exists —
so every disk enforces a ceiling, `maxPutBytes`, defaulting to `DEFAULT_MAX_UPLOAD_BYTES` (10MB).
Past it is `X_STORAGE_TOO_LARGE`, raised **before** the bytes are resident: a `Uint8Array` and a
`Blob` already know their length, and a `ReadableStream` is cancelled the moment the running total
crosses the line. Without it a route piping a 4GB request body into `disk.put(key, req.body)` grew
the heap by 4GB and the kubelet killed the pod.

**User uploads never go through `put()`.** They go direct to the disk through `grantUpload`, which
is the architecture and not an optimisation — see the round trip below. Raise `maxPutBytes` only
for a disk that really does write large objects server-side, and remember S3 caps a single PUT at
5GB whatever you set.

**`get()` buffers too, so it has the same ceiling**: `maxGetBytes`, on all three drivers,
defaulting to that disk's `maxPutBytes`. An object past it is `X_STORAGE_TOO_LARGE` — decided on
the disk's own size (the GET's `Content-Length` on s3) before a byte is read — and is read with `stream()`. It exists
because an object's size is not the server's to choose: a URL signed with no `contentLength` lands
in a bucket unmeasured, so a later `get()` of it was heap growth the uploader picked.

## Large objects — `streamRange(key, [first, last])` and `putStream(key, stream, { maxBytes })`

`streamRange` reads no byte before `first`: local through `slice(...).stream()`, memory from its
copy, s3 by one signed GET with no HEAD before it. A HEAD follows only where that answer leaves the size unsaid: a `206`
shorter than asked whose `Content-Range` ends in `/*`, or a `416` that gives none (S3's does). Where that HEAD has not the
`ETag` of the `206`, or the `206` has none, an empty or a weak one (`W/…`), nobody can say whether the part was whole,
and the read is `X_STORAGE_READ_FAILED`. A disk given a `client` of its own asks the size first,
unless the read is pinned to an `etag`. Inclusive and clamped like `get`'s range, with no ceiling because nothing is buffered;
past the end is `X_STORAGE_RANGE_UNSATISFIABLE`. On s3 the answer has to be a 206 for that window, or for
as much of it as the object has: an endpoint that ignores `Range` sends the whole object, and is
`X_STORAGE_READ_FAILED` unless the whole was asked. So is a 206 to a read that named no range, and a body that breaks off mid-read. `stream(key, { etag })` and
`streamRange(key, range, { etag })` serve that revision only — another is `X_STORAGE_OBJECT_CHANGED`
(409): s3 sends `If-Match`, local checks the file it opened against the etag at the call and again at the first read, memory compares. `/_storage`
pins every read to the etag its headers came from. `putStream` takes `contentType`, `cacheControl`,
`metadata`, `serverSideEncryption` (s3 sends it on the PUT or the multipart Create; local and memory
refuse it, `X_INVARIANT`) and a REQUIRED `maxBytes` (`PutStreamOptions`). Past it the source is cancelled, nothing
is stored and the key stays as it was (`X_STORAGE_TOO_LARGE`). `checksum`, `retention` and `legalHold`
need the bytes up front: the type omits them and an untyped caller gets
`X_INVARIANT`. On s3 a body under one part is one signed PUT and past it a signed multipart upload,
8 MiB parts (doubled every 1,000 parts, so 10,000 reach past S3's 5 TiB; never derived from
`maxBytes`), up to `STREAM_PART_BUFFERS` (4) parts held at once — in flight plus the one filling,
so memory is at most 32 MiB per stream — aborted on every exit but the Complete: Bun's
`S3File.writer()` completes on `end(error)` and sends no `x-amz-meta-*`. Local stages under
`.meta/.tmp/`, then runs `put()`'s commit steps. A driver outside this package reuses
`assertPutStream`, `pumpBounded`, `streamLimit`, `assertStreamRange`, `streamedRange` and `signedByteBound`.

## Ranged reads — `get(key, { range: [first, last] })`

```ts
import { disk } from '@ultimat3/storage';

const page = await disk('debug').get('runs/r1/http.ndjson', { range: [0, 65_535] });
page.bytes;        // at most 65 536 bytes
page.range;        // [0, 65_535] — or [0, size - 1] when the object is shorter
page.object.size;  // the WHOLE object's size, for `Content-Range: bytes 0-65535/<size>`
```

| Rule | |
|---|---|
| Offsets | `first` and `last` are BOTH inclusive — HTTP's `bytes=first-last`, S3's `Range:` |
| On the wire | s3: ONE signed GET with `Range:` and no HEAD — the bytes, the window and total size (`Content-Range`), the `ETag`, type and date all come from that one response, so a write racing the read (a shrink, a grow, an A → B → A of one length) can never pair one version's bytes with another's description. Asks at most `maxGetBytes`; the provider's 416 is `X_STORAGE_RANGE_UNSATISFIABLE` (its size from a HEAD). local: `Bun.file().slice()` in the key's queue; memory: a slice of its copy |
| Clamp | a `last` past the end is clamped to `size - 1`, as HTTP clamps it; `read.range` says what was served |
| Refusal | a `first` at or past the end — an empty object has none — is `X_STORAGE_RANGE_UNSATISFIABLE` (416); its `fix:` is the whole-object range, or the plain `get(key)` for an empty one |
| Screen | a backwards, negative, fractional or malformed tuple is the caller's defect: core's `X_INVARIANT` |
| Ceiling | `maxGetBytes` bounds the RANGE, not the object: a 40MB log is refused whole and readable 1MB at a time |
| Absence | `read.range` is present exactly when a range was asked — a third-party driver that ignored the option answers none |

**A SEALED object cannot be range-read meaningfully.** `seal()` (`@ultimat3/core`) writes one
`x1` envelope — one AES-256-GCM ciphertext, base64url, whose tag authenticates every byte — so a
slice of it neither opens nor means anything, and there is no framed or chunked form of the
envelope to slice along (`As of 2026-10`). Range-read plain objects. To page a sealed log, seal
each page as its OWN object (`runs/<id>/http/0000`, `…/0001`) and read the page you need whole.

## Write-once objects (S3 Object Lock)

```ts
import { systemClock } from '@ultimat3/core';
import { disk, isLocked } from '@ultimat3/storage';

const key = 'org/o1/ledger.csv';
const bytes = new TextEncoder().encode('a,b\n');
const now = systemClock.now();
await disk('ledger').put(key, bytes, {
  retention: { mode: 'COMPLIANCE', retainUntil: new Date(now.getTime() + 7 * 86_400_000) },
  legalHold: true,
});
const lock = await disk('ledger').retentionOf?.(key); // { retention: { mode, retainUntil }, legalHold: true }
isLocked(lock, now); // a hold, or a retention still ahead
```

| | s3 | local, memory |
|---|---|---|
| `put({ retention, legalHold })` | `x-amz-object-lock-mode` / `-retain-until-date` (ISO) / `-legal-hold` (`ON`/`OFF`) on the signed PUT — the bucket must be CREATED with Object Lock | recorded in the sidecar (local) or beside the bytes (memory) |
| `retentionOf(key)` | signed `GET ?retention` + `?legal-hold`; a bucket without Object Lock, or an object with none, is `{ legalHold: false }` | from what `put()` recorded |
| `delete` / overwrite of a locked object | sent: S3 locks a VERSION, so a DELETE writes a delete marker and a PUT a newer version — the locked version stays | **refused** — `X_STORAGE_OBJECT_LOCKED` (`ObjectLockedError`, HTTP 409; `.lock` carries the lock) — until it lapses: one version per key, so refusing is the only way to keep the bytes |

`retainUntil` must be a valid instant in the future and `mode` `GOVERNANCE` or `COMPLIANCE`
(`X_INVARIANT` before a byte moves). `COMPLIANCE` cannot be shortened by anyone; extending a
retention, releasing a hold or bypassing `GOVERNANCE` is out of band:
`aws s3api put-object-retention` / `put-object-legal-hold`. A `copy()` does not carry the source's
lock — on S3 it is per version and set by the request. The local refusal is in-process
(`keyedQueue`), like every other local write rule.

## Server-side encryption, storage classes, lifecycle

`PutOptions.serverSideEncryption` is per-object encryption, honoured where the disk can honour it:

| Disk | `put(key, body, { serverSideEncryption })` |
|---|---|
| `s3Driver` | **sent**, on one signed PUT (`Bun.S3Client` has no field for it): `x-amz-server-side-encryption: AES256` or `aws:kms`, plus `x-amz-server-side-encryption-aws-kms-key-id` when `kmsKeyId` is given (absent: the bucket's default key). An unknown algorithm, a `kmsKeyId` with `AES256`, or a key id that cannot travel as a header is `X_INVARIANT` before a byte moves |
| `localDriver`, `memoryStorageDriver` | **refused**, `X_INVARIANT` (the put-option refusal `assertPutOptions` makes): plain bytes on disk or in a `Map` are not encrypted at rest, and recording the request would answer a security review with a field the disk never honoured |

`putStream` takes it the same way: s3 sends it on the one signed PUT or the multipart Create,
local and memory refuse it. A **bucket default** is still the rule for
everything written without the option — and so are bucket lifecycle rules, storage
classes and cross-region replication: all four are bucket-side configuration and belong to
terraform, not to the framework (axiom 7 — zero platform primitives). Ultimate half-building any of
them would be a second place to look for the same setting.

What the app sweeps itself, on every disk, is `expire.ts` (`As of 2026-11-06`): the window is the
app's and required at the call.

| Call | Answers |
|---|---|
| `expireObjects({ disk, prefix, olderThanMs, keep?, clock? })` | `{ deleted, failed, spared }`. Undated is spared, a locked object is `failed`, never forced; an empty `prefix` is refused |
| `abortStaleUploads({ disk, olderThanMs, prefix?, match? })` | `{ aborted, failed, spared }` over the disk's open upload sessions |
| `objectPurgeTarget({ name, disk, prefix, match?, olderThanMs })` | `@ultimat3/jobs`' `PurgeTarget`, structurally: both sweeps as one target of the app's `purge()`. `match(key)` narrows both to one kind of file under every tenant (`org/<id>/imports/`) |

## Keys

`assertSafeKey()` runs on every key before it reaches a driver. Rejected: `..` segments,
absolute keys, backslashes, NUL/control bytes, percent-encoded separators (`%2e`, `%2f`),
empty segments, over 1024 chars, and a first segment of `.meta` (`META_DIR`) — the local driver's
sidecar namespace, reserved on **every** driver so one key rule covers disk and S3 alike. Without
it, `put('.meta/a/b.json', …)` overwrote the recorded content type of `a/b` and a route serving
that object answered attacker HTML from the app's own origin. No sanitising — a key that needed
fixing was built wrong.
`scopedKey('org-1', 'avatars', 'a.png')` is `org/org-1/avatars/a.png`; guard every
client-supplied key with `isWithinOrg(key, ctx.actor.orgId)` — a predicate that never throws: an
org id that cannot be one (empty, or carrying a separator) contains nothing, so an actor with no
org claim is `false` and not an `X_STORAGE_PATH_UNSAFE` blaming the key. A surface that serves objects pairs
it with `isTenantScoped(key)`: only a key already inside `org/` is another tenant's to refuse, so
`disk().put('brand/logo.png', …)` stays reachable while `org/org-2/…` never is. `accept.ts` asks
the pair too. `isTenantScoped` folds case (`Org/`, `ORG/`) and `isWithinOrg` does not, so a
case-variant prefix — one directory, not two, on APFS or NTFS — is refused rather than matched.

## Signed URLs

The HMAC covers the **constraints**, not just the key —
`v2 \n basePath \n METHOD \n key \n expiresAt \n maxBytes \n contentType`.
A client that edits `?x-max=` invalidates the signature — it cannot widen what it was granted.

`basePath` is the disk: the PATH of the base the URL was minted under (`/_storage/<registered
name>`). Every local disk signs with the one `STORAGE_SIGNING_SECRET`, so without it a URL for
`uploads/<key>` verified on `private/<key>` with only the path segment edited. The origin is not
signed — the route that verifies is handed a path — and an absolute `baseUrl`
(`https://cdn.example.com/_storage/local`) is compared by its pathname (`signedUrlBasePath`), where
it used to make every URL minted under it `malformed`. `canonicalRequest` and `signConstraints`
take the base path as their last argument.

The HMAC key is `signingSecret`, else `STORAGE_SIGNING_SECRET`, else the shipped
`DEV_SIGNING_SECRET` — and **only in `development` or `test`**, read with a fallback of `production`: a process that names no environment at all (`ULTIMATE_ENV` and `NODE_ENV` both unset) is refused like a production one, `As of 2026-09-23`. Anywhere else `localDriver` refuses
to construct (`X_ENV_MISSING`) unless one of those two is set to something that is not the shipped
literal: the dev literal is published in this repo, so signing with it lets anyone mint a `PUT` for
any key with a `maxBytes` and `contentType` of their choosing, which `acceptSignedUpload` then
trusts over the app's own `uploadPolicy`. Setting `STORAGE_SIGNING_SECRET=$DEV_SIGNING_SECRET`, or
pasting the literal into `signingSecret`, is refused exactly as an unset variable is. `usesDevStorageSecret()` is the
`x doctor` probe for it, the twin of core's `usesDevCursorSecret()`.

Both read **one table**, and `env` is how a caller says which. `localDriver({ root, env })` reads
the secret, the environment test and the environment the refusal names off that table;
`usesDevStorageSecret({ env })` reads it off the same one. Both default to `process.env`, so a bare
call is unchanged — pass `env` wherever the boot's environment is not the process's (`serveApp({ env })`,
a test fixture), or the guard answers about one process and the disk signs according to another.
Verification is constant-time, checks the signature *before* the expiry (a forged URL never
learns it was merely late), takes a `Clock` so tests freeze time, and returns
`{ ok: false, reason }` rather than throwing — `malformed | unsafe-key | signature-mismatch |
expired`. An S3 presign binds method and expiry, and `contentLength` where it is given: `s3Driver`
then signs `content-length` with core's `presignAwsUrl`, so the provider refuses any other length
(403, `driver-s3.live.test.ts`). Bun's presign, the path without one, signs `host` alone. Either way
`contentType` is unsigned: it becomes `response-content-type`, which governs a GET, so a PUT's
`Content-Type` is the uploader's, and the type is `promoteAttachment`'s sniff. `s3Driver` refuses
`maxBytes` with no `contentLength` (`X_STORAGE_UPLOAD_SIZE_UNDECLARED`): it has no ceiling to sign.

## Uploads sniff the content type

`Content-Type` is attacker-controlled. A `.png` that is really an HTML document is stored XSS
the moment a surface serves it back with the declared type. `validateUpload()` reads the magic
bytes (PNG, JPEG, GIF, WebP, PDF, ZIP/OOXML, SVG, the ISO-BMFF family, HTML, plain text) and
rejects any payload whose bytes contradict the declaration. Checks run cheapest-first: key → size →
allowlist → sniff → checksum.

Every ISO base media file opens with the same `ftyp` box, so the box alone says "container" and
the **major brand** after it decides (`iso-bmff.ts`): `avif`/`avis` → `image/avif`, `heic`/`heix`…
→ `image/heic`, `qt  ` → `video/quicktime`, `M4A `/`M4B ` → `audio/mp4`, `3gp*` → `video/3gpp`,
anything else → `video/mp4`. Two brands name only a container and stand in as `application/zip`
does for OOXML: `video/mp4` for a declared `audio/mp4` (an audio-only MP4 carries `isom`), and
`image/heif` (`mif1`) for `image/heic` and `image/avif`. `audio/x-m4a` and `video/x-m4v` — what a
browser reports for a picked file — normalise to `audio/mp4` and `video/mp4`, and
`uploadPolicy({ allowedContentTypes })` normalises its list the same way, so an alias in an
allowlist names the type it means.

`validateUpload({ key, declaredContentType, bytes }, uploadPolicy({ maxBytes: 5e6 }))`

**The same rule over an object already on a disk:**
`validateStoredHead({ key, declaredContentType, head, size }, policy)`, where `head` is
`disk.get(key, { range: [0, SNIFF_WINDOW_BYTES - 1] })`'s bytes (64 KiB) and `size` the object's. No
checksum, and no buffering of the object. It answers `{ key, contentType, size }`. A character cut at
the window's end is not a bad sequence. An XML or `+xml` type over the window is refused, because XML
runs a script anywhere in the document and only `validateUpload` reads all of it. On both paths, over
`MAX_LEADING_WHITESPACE` (4,096 B) of leading whitespace is `X_STORAGE_TYPE_REJECTED`.

## The direct-upload round trip

Three calls, one per hop. The **client never names the key** — it asks for a grant and is told
one — so it cannot aim an upload at another tenant, at a row it does not own, or at a size the
policy never allowed.

```ts
// 1. server, inside an action's handle: mint the grant
import { type Ctx } from '@ultimat3/core';
import {
  acceptSignedUpload,
  disk,
  grantUpload,
  uploadFile,
  uploadPolicy,
} from '@ultimat3/storage';

type UploadInput = Parameters<typeof uploadFile>[0];
declare function orgOf(actor: Ctx['actor']): string;
declare const ctx: Ctx;
declare const request: Request;
declare const secret: string;
declare const bytes: Uint8Array;
declare const filename: string;
declare const contentType: string;
declare const size: number;
declare const file: UploadInput['file'];
declare const onProgress: UploadInput['onProgress'];
declare const api: { requestUpload: UploadInput['grant'] };

const grant = await grantUpload({
  disk: disk('uploads'),
  orgId: orgOf(ctx.actor),           // the ACTOR's org, never one read off the request
  request: { filename, contentType, size },
  policy: uploadPolicy({ maxBytes: 5e6 }),
  // target: { entity: 'post', id, field: 'cover' } — omit it and the key lands under `pending/`
});

// 2. browser: PUT at it, with real progress, and get the key back
const { key } = await uploadFile({ file, grant: (request) => api.requestUpload(request), onProgress });

// 3. server, in the route mounted at `/_storage`: take it back, or refuse
const object = await acceptSignedUpload({
  url: request.url,                  // baseUrl defaults to `disk.signedUrlBase` — the very base
  secret,                            // the driver signed under, `/_storage/<disk name>`. Pass one
  disk: disk('uploads'),             // only for a route mounted somewhere else.
  orgId: orgOf(ctx.actor),
  bytes, declaredContentType: request.headers.get('content-type') ?? undefined,
  policy: uploadPolicy({ maxBytes: 5e6 }),
});
```

`acceptSignedUpload` refuses on any of: a signature that does not verify, an expired grant, a
`PUT` grant replayed as a `GET`, a key outside the actor's org, more bytes than the signature
granted, a `Content-Type` the signature does not cover, or magic bytes that contradict it.
`readSignedObject` is the GET half and applies the same verification and the same org check —
which is the `isTenantScoped`/`isWithinOrg` pair, so an app's own un-scoped `brand/logo.png` is
readable through a URL it signed and `org/org-2/…` still is not.
`uploadPolicy({ requireChecksum: true })` needs the request's declared hash, which travels as
`checksum` exactly as the content type travels as `declaredContentType`: a header the route reads
and hands over, hashed again here and refused on any disagreement.
Neither owns a `Request`, a `Response` or a status number — mounting is the host's job, and
`@ultimat3/http` is the only layer that turns an `X_*` code into a status.

**Step 3 ships.** `As of 2026-09-24` `@ultimat3/cli` mounts `PUT /_storage/:disk/*key` beside the
`GET` in `x dev` and `runRole` (#523), so an app writes steps 1 and 2 only. The route calls
`signedUploadConstraints({ url, disk, orgId })` first. That is the verified PUT constraints with
no bytes, and the signed `maxBytes` caps the body read. Then it calls `acceptSignedUploadStream`
with a policy built from the grant's own signed type and ceiling: the first 64 KiB are sniffed, the
rest piped into `disk.putStream`, so memory per upload is the window, not the body. A body that
ends inside the window, an XML type, and a required checksum nobody declared are read whole and
judged by `acceptSignedUpload`. A local or memory disk given `maxRequestBytes` (the app's
`http.maxRequestBodyBytes`) refuses at signing a single-request grant past it (`X_STORAGE_TOO_LARGE`,
the fix naming `grantMultipart`). The routes serve `definedStorage()`,
the process's one registry, which is the app's `defineStorage` when it declared one (#524).

## Uploads in parts — `grantMultipart`, `signPart`, `listParts`, `completeUpload`, `abortUpload`

`As of 2026-11-06`. Resumable, and past S3's 5 GiB single PUT. Same policy gate as `grantUpload`
(`decideGrant`, one function), every call held to the actor's org. `StorageDriver.multipart` is
optional (`MultipartCapability`, `multipart.ts`); every shipped disk has one: s3 over its signed
wire (`driver-s3-multipart*.ts`), local and memory over a part store (`multipart-staged.ts`), whose
part URLs carry `x-upload`/`x-part`/`x-len` inside the HMAC — a part is held to its exact signed
length, as s3 holds it — and land through `acceptSignedPart`. In the browser,
`uploadFile({ file, grant, multipart })` switches at `partThresholdBytes` (64 MiB): four parts in flight, each retried with core's `retry`, `resume: grant` sends only what `listParts`
lacks. `completeUpload` reads the etags on the server, so no bucket CORS exposes `ETag`.
`signPart` and `completeUpload` REQUIRE the grant's `policy`: a part no object under `maxBytes`
holds, or an assembled total past it, is `X_STORAGE_TOO_LARGE`. The declared `size` is the
client's claim and the server keeps no grant, so the policy is the bound. `completeUpload` may be
asked twice: a lost answer is settled by a look, and a repeat on a pending key answers the object.

| Code | When |
|---|---|
| `X_STORAGE_MULTIPART_UNSUPPORTED` | the driver has no `multipart` |
| `X_STORAGE_UPLOAD_UNKNOWN` | the session was never opened, or is completed or aborted |
| `X_STORAGE_PARTS_INVALID` | a named part is missing, out of order, has another etag, or is under 5 MiB and not the last |

## Attachments and orphans

An upload happens **before** the row it belongs to exists, so it lands at
`org/<orgId>/pending/<uploadId><ext>` and is promoted once there is an id:

| Call | Key |
|---|---|
| `pendingKey(orgId, uploadName(id, filename))` | `org/o1/pending/u-1.png` |
| `attachmentKey(orgId, { entity, id, field }, name)` | `org/o1/post/p-1/cover/u-1.png` |
| `promoteAttachment({ disk, key, orgId, target, policy })` | `stat`, `copy`, then `delete` — never the reverse. **`policy` is required**: the object is measured here (`stat().size` over `policy.maxBytes` is `X_STORAGE_TOO_LARGE`, and it stays under `pending/` for the sweep), because an s3 presign bounds no size. Then one ranged read of the first 64 KiB through `validateStoredHead`, because it binds no type or bytes either: a contradiction is `X_STORAGE_TYPE_REJECTED`, and it stays pending too. The URL stays valid after that read, so `copy(from, to, { ifMatch })` names the revision judged (`X_STORAGE_OBJECT_CHANGED`, on s3 a signed CopyObject), and the copy is checked: another size is refused and deleted, and an etag that differs or is unknown (SSE-KMS mints one per copy) means the copy's own head is judged. A call after the source is gone, with the attached key present, or that loses it while it runs, with a file of its size there (another size is `X_STORAGE_NOT_FOUND`), is `X_STORAGE_ALREADY_PROMOTED` (409, `meta.attachedKey`): another call moved the bytes, so this one answers the row that holds them and never deletes that key. A source that is still there with its bytes on the row's key is a confirm that did not finish, a lost answer or a dead process: call again and the object is answered. Two confirms at once may both be answered it, so before a clean-up deletes the key, ask which row holds it. Another file attached under the same name since the upload, or in the same second (S3 dates no finer), began is `X_STORAGE_OBJECT_CHANGED`, both files kept; one attached before that is replaced. AWS dates an upload in parts by its start, so there one that began before the other file was attached is refused however late it ended. A source that cannot be deleted is logged (`storage.promote.pending_kept`) and left to the sweep. The key must be a **pending** one (`isPendingKey`): an attached key a client sent back is another row's file, and moving it would delete the victim's copy (`X_STORAGE_NOT_PENDING`) |
| `sweepOrphans({ disk, orgId, olderThanMs })` | `{ deleted, failed }` for stale `pending/` keys. The age of an upload in parts counts from its start on AWS, so allow for the longest upload as well as the longest open form. `olderThanMs` is a whole number of 0 or more, refused otherwise (`X_INVARIANT`) — `NaN` read as "everything is old enough" and deleted an upload made a moment ago |
| `deleteVariants({ disk, key })` | `{ deleted, failed }` for every stored variant of one source, every revision (`list({ prefix: `${key}@` })`). **An erasure of one object must call it**: `disk.delete` leaves the variants' bytes behind. The source is the caller's to delete; a variant keeps its prefix, so an org-wide erasure by prefix already collects them |

The filename contributes nothing but its extension, and only if it matches `.[a-z0-9]{1,12}`.
`sweepOrphans` can only reach the `pending/` prefix of one org — a sweep that could touch an
attached key is a job that deletes production data the first time an app forgets to promote.

**Two lists, because one cannot be wrong.** `sweepOrphans` answers `{ deleted, failed }`: a
refused delete goes in `failed` with the disk's own words and the sweep keeps going. A single
array of "deleted" keys put every refusal in it, so an erasure sweep over a bucket whose policy
had lost `s3:DeleteObject` reported 200 objects gone that were all still there.

### Scanning on confirm: the `uploadScanner` port

`As of 2026-11-09`. An `uploadScanner` in `apps/<app>/runtime.ts` is asked by `promoteAttachment`
about every upload it attaches. It scans a per-attempt copy (`pending/scan/<random>-<name>`): server
named, so no presigned URL rewrites it after the scan, and never the row's key, so a refused second
confirm of a double-click cannot delete the file the first one attached. The clean attempt is what
is copied onto the row's key:

| Verdict | `promoteAttachment` |
|---|---|
| `{ verdict: 'clean' }` | promotes, as without a scanner |
| `{ verdict: 'infected', signature }` | deletes the pending upload and the attempt, throws `X_STORAGE_UPLOAD_INFECTED` (422, `meta.signature`) |
| `{ verdict: 'hold', reason }` | deletes the attempt, keeps the upload pending, throws `X_STORAGE_QUARANTINED` (409, `meta.reason`) — a decision made elsewhere has not cleared it yet. No policy overrides it; the same confirm promotes once the scanner answers clean |
| rejects (daemon down, timeout), or the attempt cannot be read | deletes the attempt, keeps the upload pending, throws `X_STORAGE_SCAN_UNAVAILABLE` (503) — **fail closed by default, in every environment**; `uploadPolicy({ onScanUnavailable: 'accept' })` promotes unscanned instead, unless the scanner declares `holds: true`. An infected or held verdict is refused under either |

```ts
// apps/web/runtime.ts
import type { RuntimeOverrides } from '@ultimat3/cli/serve';
import { memoryUploadScanner } from '@ultimat3/storage';
// In production, your own UploadScanner here: e.g. one streaming `body` to clamd's INSTREAM
// over Bun.connect, mapping `OK` → clean, `<sig> FOUND` → infected, anything else → reject.
export const runtime = {
  uploadScanner: memoryUploadScanner(),
} satisfies RuntimeOverrides;
```

`UploadScanner` (`@ultimat3/storage/adapter`) is `{ name, holds?, scan({ key, pendingKey, revision, size, contentType, body }) }`,
`body` a `ReadableStream`. `memoryUploadScanner()` is the reference: it flags the EICAR test string
(`EICAR_TEST_STRING`) anywhere in the stream, across chunk boundaries. Hold your adapter to the
contract with `behavesLike(uploadScannerConformance, () => yours)` from
`@ultimat3/testing/conformance`. No scanner ships: ClamAV, a vendor API, its licence and its
latency budget are the app's (axiom 8). No scanner installed, nothing is scanned.

### Hold: a decision made elsewhere — a review queue, an async vendor scan

Magic-byte sniffing closes stored XSS. It is **not** malware scanning: `application/zip` is the
OOXML container, so a macro-laden `.docx` passes `validateUpload` as a clean one does. A verdict
that is not ready inside the confirm is the scanner's `hold`, keyed by `(pendingKey, revision)` —
the upload's own key, stable across retries (`key` is the per-attempt copy), and WHICH bytes are
under it: the confirmed upload's etag, or `sha256:<hex>` on a disk with none. The upload URL stays
valid after the sniff, so a decision keyed by `pendingKey` alone clears whatever is PUT there next. One scan path; the v30
`grantUpload({ quarantine: true })` + `releaseQuarantine` flow is retired.

```ts
import type { UploadScanner } from '@ultimat3/storage/adapter';

// `approved` is your app's own store — a table a moderator's action writes.
export const reviewScanner = (approved: (upload: string) => Promise<boolean>): UploadScanner => ({
  name: 'review',
  holds: true,
  async scan({ pendingKey, revision, body }) {
    await body.cancel();
    return (await approved(`${pendingKey}@${revision}`))
      ? { verdict: 'clean' }
      : { verdict: 'hold', reason: 'awaiting a moderator' };
  },
});
```

**`holds: true` is required of a scanner that answers `hold`**, and makes its outage always refuse:
`approved` throwing (your database is down) is `X_STORAGE_SCAN_UNAVAILABLE` even under
`onScanUnavailable: 'accept'`, because only that store knows what is held. A `hold` from a scanner
that did not declare it is `X_INVARIANT`, and nothing is attached.

A held upload is still under `pending/`, so `sweepOrphans` collects one nobody ever cleared: keep
`olderThanMs` past your review window, or spare it with `keep`.

**A grant with a `target` is refused while a scanner is installed** (`X_STORAGE_TARGET_UNSCANNED`,
`grantUpload` and `grantMultipart` both): its key never passes through `promoteAttachment`, the one
place a scan runs. Grant with no `target`, then promote.

## A person's objects, for a subject export or erase

`storageSubjectTarget(() => disk(), keysOf, { name? })` is a `defineSubject({ targets })` entry
(`@ultimat3/jobs`): `keysOf(subject)` answers the person's keys (a list, or `disk().list({ prefix })`
over a prefix the app owns). The export lists each object that exists (columns: `STORAGE_SUBJECT_COLUMNS` in `src/subject-target.ts`);
the erase deletes them in bounded batches. There is no listing by owner: a key the app does not
name is not found.

## Errors

| Code | Fires when |
|---|---|
| `X_STORAGE_DISK_UNKNOWN` | `disk(name)` is not in `storage.disks`; cause lists the real ones |
| `X_STORAGE_NOT_FOUND` | `get`/`stream` on a key that does not exist |
| `X_STORAGE_PATH_UNSAFE` | traversal, absolute key, backslash, NUL, `%2e`, empty segment |
| `X_STORAGE_TOO_LARGE` | payload over the policy `maxBytes` (at validation, or measured by `promoteAttachment`), or over a disk's `maxPutBytes` / `maxGetBytes` |
| `X_STORAGE_TYPE_REJECTED` | declared type off the allowlist, or contradicted by magic bytes |
| `X_STORAGE_CHECKSUM_MISMATCH` | supplied base64 SHA-256 does not describe the bytes |
| `X_STORAGE_URL_INVALID` | a signed request that does not match what was signed — edited constraint, wrong base, wrong method, contradicting `Content-Type` |
| `X_STORAGE_URL_EXPIRED` | the grant's window closed; the signature was fine |
| `X_STORAGE_ORG_MISMATCH` | the key is well-formed and unforged, and belongs to another org |
| `X_STORAGE_UPLOAD_SIZE_UNDECLARED` | `grantUpload` with no whole `request.size` of at least 1, or `signedUrl({ maxBytes })` on s3 with no `contentLength` |
| `X_STORAGE_UPLOAD_FAILED` | client half: the presigned `PUT` answered non-2xx or never landed |
| `X_STORAGE_DELETE_FAILED` | the disk REFUSED a delete — denied `s3:DeleteObject`, a throttle, an expired credential, a read-only mount. An **absent** key is still not an error |
| `X_STORAGE_LIST_FAILED` | the disk REFUSED a listing — denied `s3:ListBucket`, a throttle, an unreadable root. An **empty** disk is still not an error |
| `X_STORAGE_TARGET_UNSCANNED` | `grantUpload`/`grantMultipart` with a `target` while an `uploadScanner` is installed — the key would skip the scan |
| `X_STORAGE_QUARANTINED` | the installed `uploadScanner` answered `hold`: the upload stays pending until it answers clean; `meta.reason` is the scanner's |
| `X_STORAGE_NOT_PENDING` | `promoteAttachment` on a key outside the org's `pending/` prefix — most often another row's attached key |
| `X_STORAGE_UPLOAD_INFECTED` | the installed `uploadScanner` found malware in an upload `promoteAttachment` was attaching; both keys are deleted, `meta.signature` names the detection |
| `X_STORAGE_SCAN_UNAVAILABLE` | the installed `uploadScanner` rejected instead of answering, under the default `onScanUnavailable: 'refuse'`; the upload stays pending for a retry |
| `X_STORAGE_ALREADY_PROMOTED` | `promoteAttachment` on a pending key another call moved, before this one or during it (a retried or doubled confirm); `meta.attachedKey` names where the bytes are |
| `X_STORAGE_PUT_FAILED` | the disk REFUSED a `put()`/`copy()` — `EACCES`, `ENOSPC`, `EROFS`, a provider's refused PUT |
| `X_STORAGE_WRITE_OUTCOME_UNKNOWN` | s3: a write got no answer and the key does not hold what was sent, so it may still land; `meta.sentSize` and `meta.sentEtag` are what to compare |
| `X_STORAGE_OBJECT_LOCKED` | local, memory: a delete, overwrite or copy onto a key under retention or a legal hold; the cause names the key, the mode and `retainUntil` or the hold, and the bytes are unchanged. Never raised by s3, where the provider keeps the locked version |
| `X_STORAGE_READ_FAILED` | the disk REFUSED a `get`/`stat`/`exists`/`stream` or the read half of a `copy` — a denied `s3:GetObject`, a throttle, an unreadable file. An **absent** object is still `X_STORAGE_NOT_FOUND`, including one deleted between the existence check and the read |
| `X_STORAGE_RANGE_UNSATISFIABLE` | `get(key, { range })` whose first byte is at or past the object's size — the 416 |
| `X_STORAGE_KEY_CONFLICT` | local and memory disks (never s3): the key's path is another key's directory, or the reverse (`a` and `a/b`) |
| `X_ENV_MISSING` | core's: S3 credential env vars, or a `localDriver` built outside development where neither `signingSecret` nor `STORAGE_SIGNING_SECRET` holds a secret other than the published `DEV_SIGNING_SECRET` |
| `X_IMAGE_UNSUPPORTED` | core's: an `avif` encode, a source no built-in decoder reads, or a `variantKey` format no variant can carry |
| `X_IMAGE_DECODE_FAILED` | core's: truncated or corrupt image bytes |

### Error classes

Every error class `src/index.ts` exports, for `instanceof` inside one process. Across a wire or
a job boundary the class is gone and the `code` is what survives — match on that.

| Class | Code | Declared in |
|---|---|---|
| `StorageError` | any `StorageErrorCode` — `STORAGE_ERROR_CODES` | `src/errors.ts` |

## Images

`variantKey()`, `srcsetDescriptors()`, `fitDimensions()` are pure — `@ultimat3/seo` builds
`srcset` from them without decoding a byte.

`variant(key, { disk, images, width, format? })` (`image-variant.ts`) is ONE variant, kept: made by
the `images` driver you pass — `runtime.ts`'s `images` port value, `@ultimat3/seo`'s
`builtinImageDriver({ read })` or a CDN's, any `ImageTransformDriver` (storage takes it structurally;
it is tier 1 beside seo and imports none of it) — and written under
`variantKey(key, { width, format, revision })`. A second call is a `stat`, never a decode
(`{ key, object, created }`); an overwritten source is a new revision, so a new key. `format`
omitted keeps a png/jpeg/webp source's encoding. Refused with core's `X_IMAGE_UNSUPPORTED`: a source
that is not a raster image (a PDF, an SVG), a gif/avif source with no `format`, and a driver that
answers another encoding than the key names. A source overwritten while the driver read it is
`X_STORAGE_OBJECT_CHANGED`, and nothing is stored. `As of 2026-11-09`.

```ts
import { builtinImageDriver } from '@ultimat3/seo';
import { disk, variant } from '@ultimat3/storage';
const images = builtinImageDriver({ read: async (src) => (await disk().get(src)).bytes });
const { key } = await variant('org/o1/post/p1/cover/u1.png', { disk: disk(), images, width: 640, format: 'webp' });
```

`warmVariants({ disk, key, widths, formats })` (`image-warm.ts`) writes every width x format of a
stored image under the key `/media` reads — `variantKey(key, { width, format, revision })`, the
revision off the etag of the bytes it read — so the job an upload enqueues pays the decode and no
visitor does. Answers `{ written, failed, skipped }`: a width above the source's is skipped, a coded
failure (an `avif`) is one entry and the rest are still written. `As of 2026-11`.

A variant key is the WHOLE source key plus the transform: `photos/hero.png` at width 640 is
`photos/hero.png@w640.webp`. The source extension stays in, so `hero.png` and `hero.jpg` are two
cache identities — it was cut, and both minted `photos/hero@w640.webp`. `width` and `height` are
whole numbers of at least 1 on `variantKey` and `fitDimensions` (`X_INVARIANT` otherwise — no
`wNaN`, no `w1.5`). `fitDimensions` never answers a zero edge (1000×1 at width 100 is 100×1) and
never upscales except under `fit: 'cover'`, which is the exact box asked for.

`variantKey(key, { revision })` adds `r<8 hex>` (`hero.png@w640-r0123abcd.webp`), so a variant names
the bytes it was made from; absent, the key is byte-identical to one minted without it.
`variantRevision(etag)` is that part of an etag, however a provider quoted it, or `undefined` when it
cannot tell two revisions apart. `variantFormatOf(contentType)` maps a stored `png`, `jpeg` or `webp`
to its format and anything else to `undefined`. A key the route cannot state from those two is a
variant served and never stored. `variantSourceOf(key)` reads a revisioned key back into
`{ source, revision }`, which is how a route refuses a variant whose source is gone or overwritten.

**`VARIANT_FORMATS` / `VariantFormat` are what a variant KEY can carry, `As of 2026-08`** —
`avif`, `webp`, `jpeg`, `png` — and this package exports no `IMAGE_FORMATS` and no `ImageFormat`. Those two names are
`@ultimat3/core`'s, over the six formats it can PROBE (`png`, `jpeg`, `webp`, `avif`, `gif`,
`svg`). Until 9.0.0 both packages exported both names over different sets, so a caller narrowing on
storage's held a type saying `gif` and `svg` could not occur and a `probeImage()` value that was
one. `isVariantFormat(format)` takes a `string`, so a probed format narrows through it with no
cast, and `variantKey()` refuses anything else with core's `X_IMAGE_UNSUPPORTED` instead of minting
`photos/hero@full.undefined`.

`transformImage()` and `blurPlaceholder()` are real, over `@ultimat3/core`'s pipeline, which is
`Bun.Image` — no `sharp`, no dependency. **It encodes `png`, `jpeg` and `webp`** — so the default
format and the default `.webp` key extension finally agree, and a `srcset` entry can be served
rather than only named. `avif` remains key and `srcset` math: it needs an OS codec the portable
backend never uses, so asking for its bytes rejects with core's `X_IMAGE_UNSUPPORTED` naming the
three that work; produce it through a CDN or a custom `ImageTransformDriver`. `png` and `webp` are
the outputs that keep alpha. The encoded size is always exactly `fitDimensions()`, so the
`width`/`height` `@ultimat3/seo` already wrote into the tag match the bytes — `contain` fits inside
the box, it does not letterbox to it. `blurPlaceholder()` returns a ThumbHash PNG `data:` URI, at
most 32px on its long edge.
`bun test` from `packages/storage`.

## Supporting exports

`As of 2026-11-02`.

| Name | What |
|---|---|
| `CopyOptions` | `copy(from, to, { ifMatch, ifAbsent })`: the source's `etag` as this disk reported it; only onto a key that holds nothing |
| `DeleteVariantsInput` | what `deleteVariants` takes: `{ disk, key }` |
| `StoredHeadCandidate` | what `validateStoredHead` reads: the key, the type, the first bytes and the WHOLE object's size |
| `ValidatedHead` | what `validateStoredHead` answers |
