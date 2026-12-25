# @ultimat3/action — `isTransientFailure`, the client graph's import rule and `sideEffects`

Moved out of `packages/action/CLAUDE.md` on 2026-11-09 (plan 101, slice 21), verbatim, to keep that
file under its 24 KB ceiling. Each is still a rule: a change that breaks one is a defect.

- **The client graph imports `@ultimat3/core/page`, never the barrel** (`client.ts`, `errors*.ts`,
  `error-titles.ts`, `wire-issues.ts`); `client-bundle.test.ts` fails on a titles table or a warning.

- **`sideEffects` lists the two titles modules**, never `false` (drops their bare imports), and the
  barrel imports neither (2026-12-25, #1891): `errors-client.ts` brings `error-titles.ts`, the three
  codes a page constructs; the classes a server raises bring `error-titles-server.ts`. Until
  then the barrel anchored all 34, so that `problemError` could title a server's refusal by code; the
  answer has its title since. An http refusal needs no http module either: core's decoders take its
  title off the body and its `retry-after` off the header (`rpc-refusal.test.ts`).

- **`isTransientFailure` INVERTS `retryDecision`'s unclassified default** (a caller's `AbortError`
  is terminal). Must survive.
