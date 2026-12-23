// The superseded rows for what apps built by hand around a framework gap: gate wrappers, CI and
// test-preload setup, locks, retry reading, sign-in and limiters. Joined onto the table in
// `superseded.ts`; each row's own match test is `superseded-hand-rolled.test.ts`.

import type { SupersededWorkaround } from './superseded';

/** Any test file: what it does by hand is the test's subject, never a workaround in the app. */
const NOT_A_TEST = /^(?!.*\.test\.[cm]?[jt]sx?$)/;

const DISCOVERY = String.raw`\.well-known\/openid-configuration`;
const PATH = new RegExp(DISCOVERY);
/** The two legs `oidcLogin` returns, wired by hand over a discovered provider. */
const LOGIN = /\boauthLogin\s*\(/;

/** `{ jwks_uri: jwksUrl } =` and `({ jwks_uri: jwksUrl }) =>`: a client READING the field. */
const DESTRUCTURED = /\{[^{}]*\}\s*(?:=(?![=>])|\)\s*=>)/g;

/**
 * Code that SERVES discovery (#1805): the path answered — compared, a `case`, a route key — as a
 * literal or by a constant naming it, or a key set address emitted as a value (`jwks_uri: …`,
 * never a destructured read or a `string` type member). A test identity provider does this.
 */
function servesDiscovery(code: string): boolean {
  const answered = new RegExp(
    `(?:===?|\\bcase)\\s*(['"\`])[^'"\`]*${DISCOVERY}\\1|(['"\`])[^'"\`]*${DISCOVERY}\\2\\s*(?:===?|:)`,
  );
  if (answered.test(code)) return true;
  const read = code.replace(DESTRUCTURED, '');
  if (/\bjwks_uri['"]?\s*:\s*(?!string\b)[^\s;,}]/.test(read)) return true;
  const named = new RegExp(
    `\\b(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*(?::[^=]+)?=\\s*(['"\`])[^'"\`]*${DISCOVERY}\\2`,
    'g',
  );
  return [...code.matchAll(named)].some(([, name]) => {
    const id = (name ?? '').replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
    return new RegExp(
      `(?:===?|\\bcase)\\s*${id}\\b|\\b${id}\\s*===?|\\[\\s*${id}\\s*\\]\\s*:`,
    ).test(code);
  });
}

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
      // `x('build', …)`: `x new`'s own bin/check.ts, until 30.0.0 made it needless.
      near: /\bx build\b|\bx\(\s*['"]build['"]/,
    },
    shippedIn: '30.0.0',
    replacement:
      'x verify, whose budgets step runs x build --target static when the stats are missing or stale',
    fix: 'x verify --json   # the budgets step builds first whenever .x/build-stats.json is missing or older than the source; delete the build step from the wrapper, and the wrapper if that was its job',
  },
  {
    // A stop script finding `x dev` by name, port or pid file and signalling it. `x stop` signals
    // the one pid this checkout's lock names; a `pkill -f` also ends every other checkout's.
    id: 'stop-by-hand',
    pattern: {
      code: /(?:^|[\s;|&({!])(?:p?kill|killall|fuser)\s+[-"'$\w]|\bprocess\.kill\s*\(/,
      files: /^(?:bin|scripts)\/stop(?:\.(?:sh|bash|[cm]?[jt]s))?$/,
      unless: (code) => /\bx stop\b|\bx\(\s*['"]stop['"]/.test(code),
    },
    shippedIn: '30.0.0',
    replacement: 'x stop, which signals only the pid in .x/dev.lock and returns once it has exited',
    fix: 'x stop --json   # exit 0 with nothing running too: make bunx x stop the whole body of the script, after its cd to the app root, and delete the pid lookup',
  },
  {
    // A local gate runner cutting the test steps into parts it runs in turn, so that no part met the
    // 8 minutes every suite once had. Only that reason, and only in `bin/` or `scripts/`: shards on
    // parallel CI runners buy wall time, which is what `--shard` is for.
    id: 'suite-sharding-wrapper',
    pattern: {
      comment: [
        /\b(?:shards?|parts?|chunks?|slices|batches)\b/i,
        /\b(?:one at a time|one by one|one after (?:another|the other)|sequential(?:ly)?|serially|in turn|in sequence)\b/i,
        /\b(?:deadline|time(?:s|d)?[- ]?out|X_VERIFY_STEP_TIMEOUT)\b/i,
        /\b(?:verify|gate|suites?)\b/i,
      ],
      files: /^(?:bin|scripts)\/(?!.*\.(?:md|test\.[cm]?[jt]sx?)$)/,
    },
    shippedIn: '32.1.0',
    replacement:
      'x verify, whose test steps each get a deadline sized by their files and last timings',
    fix: 'x verify --json   # one run of every suite: a test step over more files, or slower at its last run, gets a longer deadline, to 45 min; delete the runner and its parts (x.verify.json stepTimeoutMs still sets a deadline by hand, and x verify plan splits the gate across CI runners)',
  },
  {
    // A blocking, exclusive, transaction-scoped advisory lock by hand is the workaround whatever its
    // note says: `lockKey` is that lock, scoped to the tenant. Only that one: a session lock outlives
    // the transaction, a try-lock never waits and a shared one admits other holders, so moving any
    // of them to `lockKey` would change what it protects. Never a test (#1813): it tests the lock.
    id: 'advisory-lock-by-hand',
    pattern: { code: /\bpg_advisory_xact_lock\s*\(/, files: NOT_A_TEST },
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
    // A copied sign-in slice reaching an issuer's discovery document itself: by its path, or by
    // `discoverOAuthProvider` feeding an `oauthLogin` of its own. Never a test, and never a test
    // identity provider (#1805): `servesDiscovery` plays the issuer's side.
    id: 'oidc-by-hand',
    pattern: {
      code: /\.well-known\/openid-configuration|\bdiscoverOAuthProvider\s*\(/,
      files: NOT_A_TEST,
      unless: (code) => servesDiscovery(code) || !(PATH.test(code) || LOGIN.test(code)),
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
