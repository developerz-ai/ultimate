# 14 — The two infrastructure repos

> Part of [`overview.md`](overview.md). Depends on: 11, 07. Cross-repo: edited **from `../infrastructure` of each org**, never from here. Sweep 5.

## Consoles (an Ultimate app inside each infra repo, `console/`)
| Console | Pin | Work |
|---|---|---|
| org A | 31.63.2 | an upgrade PR to 32.0.0 has been open, green, since 2026-12-09 — retarget it to the slice-11 version, merge. Exposure: Solid 2 (`jsxImportSource`), 11 `solid-js` imports, 3 `setSolidRuntime`, 1 bare `.all()`, kit install |
| org B | 32.0.0 | patch hop as 12; un-skip `e2e`/`job` if the 04 changes remove the reason; restore `runtime-pin`, `undeclared-env` to error; rename its read token back only if it wants — 02 makes a lone `CLOUDFLARE_API_TOKEN` harmless |

## Manifests (every Ultimate app stack, both repos)
1. Regenerate each stack with `x deploy --method kustomize --emit k8s/` (07) from the app repo; diff against the hand-written base; keep only app-specific values in the overlay.
2. Liveness/startup on `/healthz` (not `/metrics`); worker preStop `x retire --wait`; grace from the emitted drain.
3. Worker `DATABASE_POOL_MAX` removed (02 derives it) or ≥ concurrency + 3.
4. Required env from `x env --contract --role <r> --json`; delete the comments that carried it.
5. `x deploy verify` green on every stack; ArgoCD sync healthy.

## Done when
- No hand-written probe, preStop or grace value remains that the emitter owns.
- 48 h after rollout: 0 `X_DB_POOL_EXHAUSTED`, 0 `FailedPreStopHook` (checked in 15).
