// The superseded rows for what apps built by hand around a framework gap: gate wrappers, CI and
// test-preload setup, locks, retry reading, sign-in and limiters. Joined onto the table in
// `superseded.ts`; each row's own match test is `superseded-hand-rolled.test.ts`.

import type { SupersededWorkaround } from './superseded';

export const HAND_ROLLED: readonly SupersededWorkaround[] = [
  {
    // A patch on a framework release below 31.52.0, the fix this row knows (first measured on
    // `@ultimat3/jobs@31.51.0`): a key naming `<pkg>@<old>` silently stops applying once the pins
    // move. A patch on 31.52.0 or later carries a bug no shipped release is known to fix, so it is
    // never matched; and the fix has the operator confirm the release carries the patch's change.
    id: 'patched-ultimat3-dependency',
    pattern: {
      code: /"@ultimat3\/[a-z0-9-]+@(?:(?:[12]?\d|30)\.\d+\.\d+|31\.(?:[1-4]?\d|5[01])\.\d+)[^"]*"\s*:\s*"[^"]*\.patch"/,
      files: /(?:^|\/)package\.json$/,
    },
    shippedIn: '31.52.0',
    replacement: 'the released fix, which x upgrade pins in lockstep',
    fix: 'x upgrade --json   # moves every @ultimat3/* in lockstep, past 31.52.0; then diff the patches/ file against the upgraded package and, once its change is in the release, delete the patchedDependencies entry and the file, and run bun install',
  },
  {
    // A workspace package's own preload installing the render loader: from 28.0.0 the framework
    // preload does it in every test process, an app root or any workspace below it.
    id: 'bunfig-jsx-preload',
    pattern: {
      comment: [/\b(?:jsx|tsx)\b/i, /\bpreload/i],
      // A preload line naming anything beside the framework's own: that alone is the extra preload.
      near: /\binstallRenderLoader\s*\(|^\s*preload\s*=(?!\s*\[?\s*["']@ultimat3\/testing\/preload["']\s*\]?\s*$)/,
    },
    shippedIn: '28.0.0',
    replacement:
      '@ultimat3/testing/preload, which installs the render loader in every test process',
    fix: '[test] preload = ["@ultimat3/testing/preload"] — the only bunfig.toml preload a workspace needs; delete the extra preload file and its entry',
  },
  {
    // A setup step linking Chromium onto the path Chrome was looked for at: the launcher reads
    // CHROME_PATH and probes the usual Chrome, Chromium and Edge locations itself.
    id: 'chrome-path-symlink',
    pattern: {
      comment: [/\bchrom(?:e|ium)\b/i, /\b(?:sym)?link\b|\bln\b/i],
      near: /\bln\s+-s\w*\s+\S*chrom/i,
    },
    shippedIn: '11.0.0',
    replacement: 'CHROME_PATH, or the built-in Chrome, Chromium and Edge probe',
    fix: "export CHROME_PATH=/usr/bin/chromium   # x verify's e2e step and x shot launch that binary directly; delete the symlink step",
  },
  {
    // A gate wrapper building first so `budgets` has stats: the step builds itself from 30.0.0.
    id: 'build-before-verify',
    pattern: {
      comment: [
        /\bbuild\b/i,
        /\b(?:budgets?|X_BUDGET_UNMEASURED|verify|gate)\b/i,
        /\b(?:first|before)\b/i,
      ],
      near: /\bx build\b/,
    },
    shippedIn: '30.0.0',
    replacement:
      'x verify, whose budgets step runs x build --target static when the stats are missing or stale',
    fix: 'x verify --json   # the budgets step builds first whenever .x/build-stats.json is missing or older than the source; delete the build step from the wrapper, and the wrapper if that was its job',
  },
  {
    // A blocking, exclusive, transaction-scoped advisory lock by hand is the workaround whatever its
    // note says: `lockKey` is that lock, scoped to the tenant. Only that one: a session lock outlives
    // the transaction, a try-lock never waits and a shared one admits other holders, so moving any
    // of them to `lockKey` would change what it protects.
    id: 'advisory-lock-by-hand',
    pattern: { code: /\bpg_advisory_xact_lock\s*\(/ },
    shippedIn: '30.0.0',
    replacement: 'db.<table>.lockKey(key, (tx) => …) and lockKeys() for several',
    fix: 'db.payouts.lockKey(key, async (tx) => { … }) — on the table the lock guards: the same pg_advisory_xact_lock over <table>:<tenant>:<key>, released at COMMIT; delete the hand-written statement',
  },
  {
    // Code reading an error's prose to decide whether to retry: every UltimateError carries the
    // decision as `retry`, in `--json` too, since 2.0.0.
    id: 'retry-in-error-prose',
    pattern: {
      code: /\b(?:cause|fix|message)\s*\.\s*(?:includes|match|startsWith|endsWith|search)\s*\(\s*(?:'[^']*|"[^"]*|`[^`]*|\/[^/]*)\b(?:retry|retryable|try again|transient|temporar)|\/[^/]*\b(?:retry|try again|transient)\b[^/]*\/\w*\.test\(\s*[\w.]*\b(?:cause|fix|message)\b/i,
    },
    shippedIn: '2.0.0',
    replacement: "error.retry — 'terminal' | 'retryable' | 'retry-after', on every UltimateError",
    fix: "retryFor(error.code) — or read error.retry, 'retryable' | 'retry-after' | 'terminal' (import { retryFor } from '@ultimat3/core'); delete the match on the error's text",
  },
  {
    // A copied sign-in slice fetching an issuer's discovery document itself. Never a test, and
    // never a test identity provider (#1805): one that answers the well-known route — compared,
    // a `case` or a route key — or emits the document's `jwks_uri` plays the issuer's side.
    id: 'oidc-by-hand',
    pattern: {
      code: /\.well-known\/openid-configuration/,
      files: /^(?!.*\.test\.[cm]?[jt]sx?$)/,
      unless:
        /(?:===?|\bcase)\s*(['"`])[^'"`]*\.well-known\/openid-configuration\1|(['"`])[^'"`]*\.well-known\/openid-configuration\2\s*(?:===?|:)|\bjwks_uri['"]?\s*:\s*(?!string\b)[^\s;,}]/,
    },
    shippedIn: '32.1.0',
    replacement: "oidcLogin(auth, { issuer, clientId, toActor }) from '@ultimat3/auth'",
    fix: "oidcLogin(auth, { issuer, clientId, toActor }) — lazy discovery and key-set refetch built in (import { oidcLogin } from '@ultimat3/auth'; x g sign-in --oidc writes the wiring); delete the copied slice",
  },
  {
    // A fleet-wide limit built from lease slots: `withLimiter` spends a declared limiter anywhere.
    id: 'limiter-on-lease-store',
    pattern: {
      comment: [/\b(?:limiter|rate[- ]?limit|token[- ]bucket|req\/s|per second)\b/i],
      near: /\bLeaseStore\b/,
    },
    shippedIn: '32.1.0',
    replacement: "withLimiter(limiter, fn) from '@ultimat3/jobs', over a declared limiter()",
    fix: "withLimiter(limiter, async () => { … }) — the gate job({ limiter }) uses, from any code (import { withLimiter } from '@ultimat3/jobs'); declare the limit once with limiter() and delete the LeaseStore slots",
  },
];
