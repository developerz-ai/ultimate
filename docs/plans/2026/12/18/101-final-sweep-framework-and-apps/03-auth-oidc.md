# 03 — OIDC sign-in as mechanism

> Part of [`overview.md`](overview.md). Depends on: 01. Tier: 2 (+ 5 template). Sweep 1, agents E★ (auth), F (cli template).

## Why
Five downstream apps carry a near-identical `apps/web/app/auth/` slice, 772–1373 non-test LOC each, copied app-to-app ("mirrors …" headers). Same shape everywhere: lazy single-flight discovery, PKCE login, callback → session → actor, dev fake IdP, boot guard on missing issuer config. That is mechanism (axiom 8): the same for a bank and a blog. Who may sign in (domain allow-list, role mapping) stays the app's.

## Files to change
- `packages/auth/src/oidc-discovery.ts` (new) — single-flight cached discovery + JWKS, TTL, refresh on `kid` miss.
- `packages/auth/src/oidc-login.ts` (new) — factory `oidcLogin({ issuer, clientId, clientSecret, scopes, toActor })` returning the `action`s (start, callback) and the `route` pair — a factory over existing primitives, like `llm()` (`packages/ai/src/llm.ts`). `toActor(claims)` is the app's convention hook.
- `packages/auth/src/oidc-dev-idp.ts` (new) — in-process fake issuer for dev/test, refused in production (`X_*` reuse: the existing dev-only refusal code in `auth/src/errors.ts`; add one only if none fits).
- `packages/auth/src/index.ts:331` — export beside `oauthLogin`; `oauthLogin` stays the generic OAuth path, OIDC is its specialisation built on it — not a second path: `oauthLogin` callers keep working, `oidcLogin` composes it.
- `packages/cli/src/templates/sign-in-oidc.ts` — the scaffold becomes wiring only (config + `toActor`), < 60 LOC generated.
- `packages/auth/README.md`, `wiki/Auth.md` (or the existing auth page) — one section, one example.

## Steps
1. E: read three of the downstream slices (discover: `grep -rl "single-flight\|discovery" <repo>/apps/web/app/auth/`) — extract the common behaviour only; write tests first against the fake IdP.
2. E: implement discovery, login factory, dev IdP; boot check refuses missing issuer config with the existing config code.
3. F: shrink the template; `x g auth oidc` output compiles and passes its own generated test.
4. G (sweep-1 dummy agent): `examples/dummy` signs in via `oidcLogin` against the dev IdP in e2e.

## Tests
- `bun test ./packages/auth/src/oidc-login.test.ts` — happy path, state mismatch, nonce replay, expired id_token, unknown `kid` → one refresh then refuse.
- `bun test ./packages/auth/src/oidc-discovery.test.ts` — 50 concurrent first calls → 1 fetch.
- `bun test ./packages/cli/src/templates/sign-in-oidc.test.ts`.

## Done when
- `examples/dummy` signs in through `oidcLogin` against the dev IdP in its e2e (closes this slice). Downstream replacement is proved in 12, after the release — not a condition here.
- `bun run verify` green.
