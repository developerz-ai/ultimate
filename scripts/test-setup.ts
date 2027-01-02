// The bunfig preload for the framework repo itself: frozen clock, seeded RNG, sealed network,
// custom matchers, framework fixtures. Every package's tests run under the same rules the
// framework enforces on the apps it generates — nondeterminism is a bug here too.
//
// Imported by relative path on purpose: a preload runs before anything else, so it must not depend
// on workspace symlinks being installed. Generated apps use `@ultimat3/testing/preload` instead.

// A green run prints the reporter and nothing else: the process logger's lines go to a sink.
import '../packages/testing/src/quiet-logs';
import { closeE2eBrowsersAtRunEnd } from '../packages/testing/src/cdp-browser-lease';
import {
  captureDeterminism,
  installDeterminism,
  restoreCapturedDeterminism,
} from '../packages/testing/src/determinism';
import { installTabA11yAudit } from '../packages/testing/src/e2e-a11y-tabs';
import { installNamedE2eVerdict } from '../packages/testing/src/e2e-named-file';
import { onFileBoundary } from '../packages/testing/src/file-boundary';
import { registerFrameworkFixtures } from '../packages/testing/src/framework-fixtures';
import '../packages/testing/src/matchers';
import { enablePgliteIdleStatsFlush } from '../packages/db/src/adapter';
import { PGLITE_SNAPSHOT_ENV } from '../packages/db/src/pglite';
import { installRenderLoader } from '../packages/render/src/module-loader';
import { installModuleMockBoundary } from '../packages/testing/src/module-mock-boundary';
import { installPerTestReset } from '../packages/testing/src/per-test-reset';
import { installRegistryLeakGuard } from '../packages/testing/src/registry-leak-guard';
import { sealNetwork } from '../packages/testing/src/sealed-network';
import { TEST_PROOF_ENV } from '../packages/testing/src/test-proof';
import { installTestSealKey } from '../packages/testing/src/test-seal-key';
import { RUNNING_FILES_ENV, sayRunning } from './lib/running-files';

// Read by `machine-beat.ts`, and only beside it: which files ran while the runner stood still. Said
// again as each later file starts: without `--isolate` one process runs them all, and this body once.
const watched = Bun.env[RUNNING_FILES_ENV];
sayRunning(Bun.main, watched);
onFileBoundary(() => sayRunning(Bun.main, watched));

// A green test that proved nothing is red here today, and in an app from the next major. Set, never
// overwritten: a test of the warning starts its child with the other value.
Bun.env[TEST_PROOF_ENV] ??= 'strict';

// The same throwaway seal key an app's preload installs: no test over a `.sealed()` column has to
// mint one, and none is `X_SEAL_KEY_MISSING` on a clone with no `.secrets.key`. A test whose
// SUBJECT is the missing key deletes the variable itself and restores it.
installTestSealKey();

// About 150 test files boot an embedded Postgres of their own, and each ran `initdb`. One snapshot of
// the empty cluster, checksummed and keyed by PGlite's version, serves them all; no file's data is
// ever in it, since it is written before the booting caller's first statement.
Bun.env[PGLITE_SNAPSHOT_ENV] ??= `${import.meta.dir}/../.x/cache`;

const seed = Number.parseInt(Bun.env['ULTIMATE_TEST_SEED'] ?? '', 10);
const now = Bun.env['ULTIMATE_TEST_NOW'];

installDeterminism({
  ...(Number.isFinite(seed) ? { seed } : {}),
  ...(now === undefined ? {} : { now }),
});

registerFrameworkFixtures();

// The same per-FILE clock reset an app's preload installs: a file that advanced the frozen instant
// and never put it back handed every later file on the worker a moved clock — measured, 2.8 s
// behind `runtime-bus.live.test.ts`, which turned `x tasks`' `lastFiredAtMs` red.
const installedClock = captureDeterminism();
const flushIdleStats = enablePgliteIdleStatsFlush();
onFileBoundary(async () => {
  try {
    if (captureDeterminism().frozenAt > installedClock.frozenAt) await flushIdleStats();
  } finally {
    restoreCapturedDeterminism(installedClock);
  }
});

// A worker runs many packages' files in one process (`bun test <path>` all of them), so a file that
// leaves a process-global registry dirty fails a later file in another package. The guard names it.
installRegistryLeakGuard();

// Every `.tsx` compiles to the server factory from the first file on. Bun's own compile is wrong
// on every Bun, and from 1.4.3 it is a link-time `SyntaxError: Export named 'jsxDEV' not found` in every file that imports
// a component (issue #883). The same loader an app's preload installs, so a framework suite runs
// its components the way an app does; a suite whose subject is a process WITHOUT it spawns one.
installRenderLoader();

// The per-TEST half, the same one an app's preload installs: the jobs event bus STORES what it is
// handed, so an answer one test published would resume the next test's waiting run.
installPerTestReset();

// The same module-mock boundary an app's preload installs: a `mock.module` is put back when its file
// ends, so no later file on the worker reads another file's fake.
installModuleMockBoundary();

// The same raw-tab accessibility audit an app's preload installs: a tab a framework suite drives
// itself fails its test on an unnamed control exactly as an `e2eTest` page does.
installTabA11yAudit();

// The same verdict an app's preload installs: an e2e file named to `bun test` that tested nothing for
// want of a browser is red. `x test` and `x verify` count for themselves and still report a skip.
installNamedE2eVerdict();

// The per-FILE half, the same one an app's preload installs: the LIFECYCLE is one process' too, and
// a drain is terminal. A file that drained the process — or that emitted a real SIGINT at it, as a
// signal test does — left every later file on the worker answering 503 X_DRAINING for a reason
// nothing in that file explains. Each file starts from a live lifecycle, as a file run alone would
// have it.
const { resetLifecycle } = await import('@ultimat3/core');
onFileBoundary(resetLifecycle);

// Opt-out is an env var, not an API, so no test file can quietly unseal the network for itself.
if (Bun.env['ULTIMATE_TEST_ALLOW_NET'] !== '1') sealNetwork();

// One Chrome per run, not per suite: suites that lease a browser (`leaseE2eBrowser`) share it, and
// only a preload's `afterAll` runs after every file — Bun fires neither `exit` nor `beforeExit`
// under `bun test`. Under `--isolate` it runs after each file, which is also correct.
closeE2eBrowsersAtRunEnd();
