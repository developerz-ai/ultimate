// One responsibility: WHICH Chrome, with which flags, and how many starts it gets — the candidate
// list, the launch deadline and the one relaunch. One start of the process is
// `cdp-launch-attempt.ts`; the connection is `cdp-connection.ts`. Its callers: `pdf()` here, and
// `@ultimat3/testing`'s e2e driver and `x shot` through `@ultimat3/scraping/cdp`.

import { finiteCount } from '@ultimat3/core';
import type { CdpLaunchAttempt } from './cdp-errors';
import { CdpBrowserMissingError, CdpLaunchFailedError } from './cdp-errors';
import type { LaunchedBrowser } from './cdp-launch-attempt';
import { LAUNCH_REAP_MS, launchAttempt } from './cdp-launch-attempt';
import { chromeCandidates } from './cdp-launch-candidates';
import { startsChrome } from './cdp-launch-probe';
import type { CdpWire } from './cdp-launch-wire';
import { defaultWire, wireFlag } from './cdp-launch-wire';
import { hostResolverRules } from './host-resolver-rules';

export type { LaunchedBrowser } from './cdp-launch-attempt';
export { CLOSE_GRACE_MS, LAUNCH_REAP_MS } from './cdp-launch-attempt';
export { chromeCandidates } from './cdp-launch-candidates';
export type { CdpWire } from './cdp-launch-wire';
export { defaultWire } from './cdp-launch-wire';

/**
 * Where a Chrome is, in the order worth trying. `CHROME_PATH` first because it is the operator's
 * answer and the only one that can be right on a machine none of the rest describes; after it, the
 * install locations of THIS platform (`cdp-launch-candidates.ts`) — on Linux the `/usr/bin` names
 * GitHub-hosted `ubuntu-latest` ships, which is what lets the browser-backed suite run in CI with
 * **no download step and no new dependency**; on Windows Chrome and Edge; on macOS the app bundles.
 */
export const CHROME_PATH_ENV = 'CHROME_PATH';
export const CHROME_CANDIDATES: readonly string[] = chromeCandidates(process.platform, process.env);

/**
 * The first candidate that is a browser this machine can start, or `undefined`. An absent browser is
 * a SKIP, never a failure — and so is one that is installed but cannot start (`startsChrome`,
 * `cdp-launch-probe.ts`; on `win32` existence alone, since `chrome.exe --version` never exits).
 * `platform` is a parameter so the Windows and macOS lists are asserted on a Linux runner too.
 *
 * `CHROME_PATH` is answered as given, and never probed: it is the operator's answer, the only one
 * that can be right on a machine none of the candidates describes, and it is how a wrapper or a
 * non-standard build is named at all.
 */
export async function findChrome(
  env: Readonly<Record<string, string | undefined>>,
  platform: string = process.platform,
): Promise<string | undefined> {
  const declared = env[CHROME_PATH_ENV];
  if (declared !== undefined && declared !== '') {
    return (await Bun.file(declared).exists()) ? declared : undefined;
  }
  for (const candidate of chromeCandidates(platform, env)) {
    if (!(await Bun.file(candidate).exists())) continue;
    if (await startsChrome(candidate, platform)) return candidate;
  }
  return undefined;
}

/**
 * The two flags a CONTAINER needs, regardless of which process launches Chrome: the sandbox needs
 * privileges CI (and an Ubuntu 23.10+ host with AppArmor's unprivileged-user-namespace restriction
 * — Chrome exits "No usable sandbox" there with neither) does not grant, and `/dev/shm` is 64 MB in
 * a default container, which crashes the renderer on any real page.
 *
 * Exported, and in `chromeLaunchFlags` below, so every launcher carries the SAME two. `x shot` had
 * neither while it launched through `puppeteer-core`, so a box where `x verify`'s e2e gate ran green
 * could not run `x shot` at all; since 22.0.0 it launches through `launchChrome` here.
 */
export const CONTAINER_CHROME_ARGS: readonly string[] = ['--no-sandbox', '--disable-dev-shm-usage'];

/**
 * The flags, and every one of them earns its line.
 *
 * `--headless=new` is Chrome's own headless rather than the retired shim. The wire flag is
 * `--remote-debugging-pipe` wherever the pipe can be held (`cdp-pipe.ts` says why it is not the
 * WebSocket): no port, so two suites on one machine can never collide, and nothing but this process
 * can drive the browser — and `--remote-debugging-port=0` on Windows (`cdp-launch-wire.ts`). A
 * throwaway `--user-data-dir` because a run sharing a profile with a real browser inherits its
 * cookies and locks its files.
 */
/**
 * Chrome's restricted ports an unprivileged `port: 0` can be handed (net/base/port_util.cc, the
 * entries at or above 1024): loading one is `net::ERR_UNSAFE_PORT`. A launch that drives pages it
 * serves itself on an ephemeral port — the e2e browser — allows them; nothing else does.
 */
export const CHROME_RESTRICTED_PORTS: readonly number[] = [
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6679, 6697, 10080,
];

/**
 * A fresh profile fetched 41 MB from Google in its first 25 s, 33.6 MB of it a language model
 * (Chrome 159, 2027-01-01), and that load is in Chrome's own estimate of the connection: a page saw
 * `2g`. With all three it is 0.5 MB, a spelling dictionary. The first alone changes nothing.
 *
 * ONE `--disable-features`: Chrome reads the last, so a second feature joins this line.
 */
const NO_TRAFFIC_OF_ITS_OWN: readonly string[] = [
  '--disable-background-networking',
  '--disable-component-update',
  `--disable-features=${['OptimizationHints', 'OptimizationGuideModelDownloading'].join(',')}`,
];

export const chromeLaunchFlags = (
  profileDir: string,
  wire: CdpWire = defaultWire(process.platform),
  sandbox = false,
  allowedPorts: readonly number[] = [],
  onlyHosts?: readonly string[],
): readonly string[] => [
  '--headless=new',
  wireFlag(wire),
  `--user-data-dir=${profileDir}`,
  // `sandbox: true` drops `--no-sandbox` alone: `/dev/shm` is as small in a production container.
  ...(sandbox
    ? CONTAINER_CHROME_ARGS.filter((arg) => arg !== '--no-sandbox')
    : CONTAINER_CHROME_ARGS),
  '--disable-gpu',
  // The cookie store's encryption key comes from the OS keyring, asked over D-Bus on the first
  // cookie access — which is the first navigation. With no keyring answering, Chrome waits out the
  // D-Bus timeout: measured 7-25 s on the first `Page.navigate` of every launch, against a 30 s CDP
  // deadline, which is the intermittent `X_CDP_TIMEOUT` of a full e2e run. A throwaway profile has
  // no secret worth a keyring. `x shot` launches through here too, so it has both.
  '--password-store=basic',
  '--use-mock-keychain',
  // Nothing here should reach the network on its own account, and a first-run bubble or an update
  // check is a page load the test did not ask for.
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-extensions',
  // `--disable-extensions` leaves Google Chrome's COMPONENT extensions running, each with a page of
  // its own: the hangouts one (nkeimhogjdpnpccoofpliimaahmaaome) loads `thunk.js` while the browser
  // starts, and `x shot`'s browser-wide interception paused it and logged it as an off-list request
  // of the page under test (CI, 2026-10-09). A test browser runs no page it was not handed.
  '--disable-component-extensions-with-background-pages',
  ...NO_TRAFFIC_OF_ITS_OWN,
  // Beside the ports, WebGL in software: Chrome no longer falls back to it unasked, so a page that
  // draws with it was blank on a machine with no GPU (Chrome 159, 2026-12-23). `unsafe` is about
  // hostile shaders, so only a launch that drives pages it serves itself asks for it.
  ...(allowedPorts.length === 0
    ? []
    : [`--explicitly-allowed-ports=${allowedPorts.join(',')}`, '--enable-unsafe-swiftshader']),
  ...(onlyHosts === undefined ? [] : [`--host-resolver-rules=${hostResolverRules(onlyHosts)}`]),
  'about:blank',
];

/**
 * How long a COLD start may take before the browser is given up on. Its own number, never the
 * per-call deadline: measured 2026-10-02 over `scaffold-smoke` on free `ubuntu-latest` runners, the
 * first launch of a job cost 5-19 s more than a warm one in 11 green jobs, and the one red job was
 * still printing start-up lines when a 30 s deadline killed it. Twice that, and finite: a browser
 * that exits says so at once (its pipe closes), so only one alive and silent waits this long.
 */
export const LAUNCH_TIMEOUT_MS = 60_000;

/**
 * Starts per launch: the first, and ONE more on a fresh profile after the first was reaped. A
 * process start is the one step here whose failure can belong to the machine rather than the
 * binary — and the second start of a cold binary is a warm one. Never a loop: two starts that both
 * went unanswered are `X_CDP_LAUNCH_FAILED` carrying both.
 */
export const LAUNCH_ATTEMPTS = 2;

/**
 * The longest `launchChrome` is DESIGNED to take, for any `timeoutMs` up to `LAUNCH_TIMEOUT_MS`:
 * every start given its whole deadline, each failed one its bounded reap. A hook that wraps a launch
 * and gives it less is killed by Bun before the relaunch, and the `X_CDP_LAUNCH_FAILED` that would
 * have named the slow step never surfaces — the shape of four CI flakes (plan 101, F1).
 */
export const LAUNCH_BUDGET_MS = LAUNCH_ATTEMPTS * (LAUNCH_TIMEOUT_MS + LAUNCH_REAP_MS);

/**
 * The longest a launched browser lives when its caller names no bound: one hour from its spawn, then
 * `SIGKILL` from the OS. Never the way a browser ends — `close()` is — but the way one ends whose
 * caller vanished. An hour, because an e2e lease holds ONE browser for a whole run; a caller with a
 * shorter job (`pdf()`'s one render) passes its own `lifetimeMs`.
 */
export const BROWSER_LIFETIME_MS = 60 * 60_000;

export interface LaunchOptions {
  readonly executable: string;
  /** Every CDP call's deadline once the browser is up. */
  readonly timeoutMs: number;
  /** The first answer's deadline, per start. Defaults to the larger of `timeoutMs` and `LAUNCH_TIMEOUT_MS`. */
  readonly launchTimeoutMs?: number | undefined;
  /** The wire. Defaults to this platform's (`defaultWire`): the pipe, and on Windows the port. */
  readonly wire?: CdpWire | undefined;
  /** From each start, the longest the process may live before the OS kills it. `BROWSER_LIFETIME_MS`. */
  readonly lifetimeMs?: number | undefined;
  /**
   * Keep Chrome's sandbox — no `--no-sandbox`. Off by default, for the e2e driver and `x shot` on CI
   * runners that cannot grant it; ON for `pdf()`, which renders user content in production
   * (`pdfLaunchOptions`, `pdf-render.ts`, says why).
   */
  readonly sandbox?: boolean | undefined;
  /** Ports Chrome otherwise refuses to load (`CHROME_RESTRICTED_PORTS`): the e2e browser's own servers. */
  readonly allowedPorts?: readonly number[] | undefined;
  /** The only hosts this browser may dial, WebSockets included (`host-resolver-rules.ts`). */
  readonly onlyHosts?: readonly string[] | undefined;
}

/** What `launchFoundChrome` passes through to `launchChrome`, beside the deadline. */
export type FoundChromeOptions = Pick<LaunchOptions, 'lifetimeMs' | 'sandbox' | 'onlyHosts'>;

/**
 * Start Chrome on a throwaway profile and answer once it has answered one CDP call. A browser that
 * dies or stays silent is started once more; twice is `X_CDP_LAUNCH_FAILED` with each start's own
 * stderr and whether it exited or was killed at the deadline.
 */
export async function launchChrome(options: LaunchOptions): Promise<LaunchedBrowser> {
  // Screened: `setTimeout(fn, NaN)` fires in 1 ms, which reports a healthy browser as silent.
  const launchTimeoutMs = finiteCount(
    'launchChrome',
    'launchTimeoutMs',
    options.launchTimeoutMs ?? Math.max(options.timeoutMs, LAUNCH_TIMEOUT_MS),
    1,
  );
  const lifetimeMs = finiteCount(
    'launchChrome',
    'lifetimeMs',
    options.lifetimeMs ?? BROWSER_LIFETIME_MS,
    1,
  );
  const wire = options.wire ?? defaultWire(process.platform);
  const failures: CdpLaunchAttempt[] = [];
  while (failures.length < LAUNCH_ATTEMPTS) {
    const started = await launchAttempt({
      executable: options.executable,
      flags: (profileDir) =>
        chromeLaunchFlags(
          profileDir,
          wire,
          options.sandbox === true,
          options.allowedPorts ?? [],
          options.onlyHosts,
        ),
      wire,
      timeoutMs: options.timeoutMs,
      launchTimeoutMs,
      lifetimeMs,
    });
    if (started.ok) return started.browser;
    failures.push(started.failure);
    // A process that outlived SIGKILL's grace still holds the machine; a second beside it is the
    // load that made the first one late.
    if (!started.reaped) break;
  }
  throw new CdpLaunchFailedError({ executable: options.executable, attempts: failures });
}

/** `findChrome` then `launchChrome`. Refuses by name when there is no browser to drive. */
export async function launchFoundChrome(
  env: Readonly<Record<string, string | undefined>>,
  timeoutMs: number,
  options: FoundChromeOptions = {},
): Promise<LaunchedBrowser> {
  const executable = await findChrome(env);
  if (executable === undefined) {
    throw new CdpBrowserMissingError({ tried: chromeCandidates(process.platform, env) });
  }
  return launchChrome({ executable, timeoutMs, ...options });
}
