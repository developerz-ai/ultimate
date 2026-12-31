// The one list that names every guard the framework ships, and what `x new` writes into `guards/`.
//
// `x new` shipped ZERO guards while the `AGENTS.md` it writes stated nine non-negotiables — five of
// which nothing enforced, each measured green on `x verify` in a scaffolded app. The mechanism was
// never missing: `guards/` is discovered, not registered, and runs inside the `boundaries` step
// (`packages/cli/src/guards.ts`). What was missing is any guard to discover. Four of the five are
// here; the fifth, money-as-float, has no static signature and is answered by the `Money` type
// instead — `scaffold-docs.ts` says so where an author reads it.
//
// The other five are about what the app is like to USE, which no row of `AGENTS.md` had ever been
// about: a control a keyboard cannot reach, a focus ring taken away and not replaced, an image with
// no box, an animation the compositor cannot run, an island nobody has seen fail, and one that
// fails BLANK — its server markup cleared outside `mountOver`. Each is
// statically decidable from the file alone — the reason those five and not the many that are not.
//
// The seven after those are about the STYLESHEET, which Biome does not read at all: a length, a
// breakpoint, a layer, a shadow and a tempo off their scales, a class the sheet never compiled and
// a custom property nothing declares. Until they shipped, raw colour was the only one of the
// design system's rules a scaffolded app's gate held.
//
// And one is about DATA: a `repo.ts` reads through the typed handle. It ships because the generator
// used to emit string SQL, and every app that started from it copied the shape. One is about the
// NETWORK: a server `fetch(` carries a signal, or is `outbound()` from `@ultimat3/core/outbound`. `error-declared`
// is `bare-error`'s second half: an app code is declared once, with core's `defineError`. One is
// about the TAB: an island polls with `visibleInterval()`, which a hidden tab and a lost session stop.
// One is about the QUESTION: a destructive act asks through `ConfirmDialog`, never `confirm(`.
// One is about the POOL: a database call per row runs through `mapBounded`, never all at once.
// Two more are about the REPO: an `await` per turn of a loop, REPORT ONLY (`severity: 'warning'`)
// until the apps are clean of it, and a `.all()` that says no bound — failing the gate in every
// app since major 32 (an older app's report-only copy is lifted by `x upgrade`). One is
// about the ENVIRONMENT: a variable is read only once `app.config.ts` declares it. Five are about
// MOTION and EFFECTS: `motion-adapter`, `raw-frame-loop` and `effect-without-fallback` are errors
// everywhere since major 32; the SCRIPT halves of two stylesheet rules, `raw-motion-script` and
// `animated-layout-script`, are report-only by their own declaration, and `x new` writes their
// `"error"` rows into `guards/shipped.json` (`STRICT_FROM_NEW`). So is one about SOLID 2:
// `legacy-jsx-attribute`, a camelCase DOM attribute Solid 2 no longer maps, on a native tag. And one
// about JOBS: `unawaited-enqueue`, an `.enqueue()` whose promise nobody holds. And one about the
// app's own TESTS: `frozen-clock-limit`, a limit on `Date.now() - started`, which the test preload
// freezes, so it never fails. One is about SECRETS: `hardcoded-secret`, a credential its issuer marks
// with a prefix, in the code or its configuration. It is a guard because every rule read off an app's source text is one:
// Biome takes no rule of ours, and `scripts/test-*.ts` judge this repository alone.

import { SHIPPED_GUARD_NAMES as NAMES, type ShippedGuardName } from '../guards-shipped-names';
import { animatedLayoutPropertyGuardFiles } from './guard-animated-layout-property';
import { animatedLayoutScriptGuardFiles } from './guard-animated-layout-script';
import { bareErrorGuardFiles } from './guard-bare-error';
import { dialogLightDismissGuardFiles } from './guard-dialog-light-dismiss';
import { effectWithoutFallbackGuardFiles } from './guard-effect-without-fallback';
import { errorDeclaredGuardFiles } from './guard-error-declared';
import { fixtureInImageGuardFiles } from './guard-fixture-in-image';
import { focusVisibleGuardFiles } from './guard-focus-visible';
import { frozenClockLimitGuardFiles } from './guard-frozen-clock-limit';
import { hardcodedSecretGuardFiles } from './guard-hardcoded-secret';
import { imageDimensionsGuardFiles } from './guard-image-dimensions';
import { imageExcludedImportGuardFiles } from './guard-image-excluded-import';
import { internalHrefGuardFiles } from './guard-internal-href';
import { islandMountClearsGuardFiles } from './guard-island-mount-clears';
import { islandWithoutStatesGuardFiles } from './guard-island-without-states';
import { legacyJsxAttributeGuardFiles } from './guard-legacy-jsx-attribute';
import { motionAdapterGuardFiles } from './guard-motion-adapter';
import { motionReducedGuardFiles } from './guard-motion-reduced';
import { nativeConfirmGuardFiles } from './guard-native-confirm';
import { rawBreakpointGuardFiles } from './guard-raw-breakpoint';
import { rawColourGuardFiles } from './guard-raw-colour';
import { rawFetchGuardFiles } from './guard-raw-fetch';
import { rawFrameLoopGuardFiles } from './guard-raw-frame-loop';
import { rawIntervalGuardFiles } from './guard-raw-interval';
import { rawLengthGuardFiles } from './guard-raw-length';
import { rawMotionGuardFiles } from './guard-raw-motion';
import { rawMotionScriptGuardFiles } from './guard-raw-motion-script';
import { rawShadowGuardFiles } from './guard-raw-shadow';
import { rawZIndexGuardFiles } from './guard-raw-z-index';
import { repoAwaitInLoopGuardFiles } from './guard-repo-await-in-loop';
import { repoRawSqlGuardFiles } from './guard-repo-raw-sql';
import { repoUnboundedGuardFiles } from './guard-repo-unbounded';
import { runtimePinGuardFiles } from './guard-runtime-pin';
import { semanticInteractiveGuardFiles } from './guard-semantic-interactive';
import { stateColourGuardFiles } from './guard-state-colour';
import { unawaitedEnqueueGuardFiles } from './guard-unawaited-enqueue';
import { unboundedFanoutGuardFiles } from './guard-unbounded-fanout';
import { undeclaredCustomPropertyGuardFiles } from './guard-undeclared-custom-property';
import { undeclaredEnvGuardFiles } from './guard-undeclared-env';
import { undefinedStyleClassGuardFiles } from './guard-undefined-style-class';
import { untranslatedStringGuardFiles } from './guard-untranslated-string';
import { unzonedDateGuardFiles } from './guard-unzoned-date';
import type { GeneratedFile } from './naming';

/**
 * Every guard the framework ships, keyed by the ONE list of names (`guards-shipped-names.ts`, a
 * leaf the serving graph may read): a `Record`, so tsc refuses a name without its module and a
 * module without its name. The `boundaries` step runs each from the installed framework; a new
 * shipped guard is one module beside these, one name there and one row here.
 */
const SHIPPED: Readonly<Record<ShippedGuardName, () => readonly GeneratedFile[]>> = {
  'animated-layout-property': animatedLayoutPropertyGuardFiles,
  'animated-layout-script': animatedLayoutScriptGuardFiles,
  'bare-error': bareErrorGuardFiles,
  'dialog-light-dismiss': dialogLightDismissGuardFiles,
  'effect-without-fallback': effectWithoutFallbackGuardFiles,
  'error-declared': errorDeclaredGuardFiles,
  'fixture-in-image': fixtureInImageGuardFiles,
  'focus-visible': focusVisibleGuardFiles,
  'frozen-clock-limit': frozenClockLimitGuardFiles,
  'hardcoded-secret': hardcodedSecretGuardFiles,
  'image-dimensions': imageDimensionsGuardFiles,
  'image-excluded-import': imageExcludedImportGuardFiles,
  'internal-href': internalHrefGuardFiles,
  'island-mount-clears': islandMountClearsGuardFiles,
  'island-without-states': islandWithoutStatesGuardFiles,
  'legacy-jsx-attribute': legacyJsxAttributeGuardFiles,
  'motion-adapter': motionAdapterGuardFiles,
  'motion-reduced': motionReducedGuardFiles,
  'native-confirm': nativeConfirmGuardFiles,
  'raw-breakpoint': rawBreakpointGuardFiles,
  'raw-colour': rawColourGuardFiles,
  'raw-fetch': rawFetchGuardFiles,
  'raw-frame-loop': rawFrameLoopGuardFiles,
  'raw-interval': rawIntervalGuardFiles,
  'raw-length': rawLengthGuardFiles,
  'raw-motion': rawMotionGuardFiles,
  'raw-motion-script': rawMotionScriptGuardFiles,
  'raw-shadow': rawShadowGuardFiles,
  'raw-z-index': rawZIndexGuardFiles,
  'repo-await-in-loop': repoAwaitInLoopGuardFiles,
  'repo-raw-sql': repoRawSqlGuardFiles,
  'repo-unbounded': () => repoUnboundedGuardFiles(),
  'runtime-pin': runtimePinGuardFiles,
  'semantic-interactive': semanticInteractiveGuardFiles,
  'state-colour': stateColourGuardFiles,
  'unawaited-enqueue': unawaitedEnqueueGuardFiles,
  'unbounded-fanout': unboundedFanoutGuardFiles,
  'undeclared-custom-property': undeclaredCustomPropertyGuardFiles,
  'undeclared-env': undeclaredEnvGuardFiles,
  'undefined-style-class': undefinedStyleClassGuardFiles,
  'untranslated-string': untranslatedStringGuardFiles,
  'unzoned-date': unzonedDateGuardFiles,
};

/**
 * Guards that ship report-only (`severity: 'warning'`) to every app that predates them and fail
 * a new one: `x new` writes their `"error"` row. A guard that is strict for everyone needs no row.
 */
const STRICT_FROM_NEW: readonly ShippedGuardName[] = [
  'animated-layout-script',
  'frozen-clock-limit',
  'hardcoded-secret',
  'legacy-jsx-attribute',
  'raw-motion-script',
  'unawaited-enqueue',
];

/** The names, in the order every list of them is shown. */
export const SHIPPED_GUARD_NAMES: readonly string[] = NAMES;

/**
 * The shipped guard of that name with its test, or `undefined` when the name is not one — which
 * is an app's own convention, and `x g guard` then writes the blank template instead.
 */
export const shippedGuardFiles = (name: string): readonly GeneratedFile[] | undefined =>
  (Object.hasOwn(SHIPPED, name) ? SHIPPED[name as ShippedGuardName] : undefined)?.();

/**
 * The current text of a shipped guard's rule file (`guards/<name>.ts`), or `undefined` when the
 * name was never shipped — what `x doctor` compares an app's copy against.
 */
export const shippedGuardSource = (name: string): string | undefined => {
  const contents = shippedGuardFiles(name)?.find(
    (file) => file.path === `guards/${name}.ts`,
  )?.contents;
  // A guard is source text; bytes would be a template bug, and comparing them as text would hide it.
  return typeof contents === 'string' ? contents : undefined;
};

/**
 * Every rule-file text that reads as current for a shipped guard: the template, alone since major
 * 32 lifted the one earlier form an app could keep (`repo-unbounded`'s report-only copy). Empty
 * when the name was never shipped.
 */
export const shippedGuardSources = (name: string): readonly string[] => {
  const current = shippedGuardSource(name);
  return current === undefined ? [] : [current];
};

/** A rule-file text a shipped guard has been emitted as, and how that form reports. */
export interface ShippedGuardForm {
  readonly source: string;
  readonly severity: 'error' | 'warning';
}

/** `severity: 'warning',` on a line of its own: the one spelling a shipped template emits. */
const REPORT_ONLY = /^\s*severity:\s*'warning',\s*$/m;

/** Whether a guard's rule-file text reports only. */
export const reportOnlyForm = (source: string): boolean => REPORT_ONLY.test(source);

/**
 * Every current form of a shipped guard with its severity, the template first — what the
 * `vendored-guards` codemod matches an app's copy against. Empty when the name was never shipped.
 */
export const shippedGuardForms = (name: string): readonly ShippedGuardForm[] =>
  shippedGuardSources(name).map((source) => ({
    source,
    severity: reportOnlyForm(source) ? 'warning' : 'error',
  }));

/** The current text of a shipped guard's test (`guards/<name>.test.ts`), or `undefined`. */
export const shippedGuardTest = (name: string): string | undefined => {
  const contents = shippedGuardFiles(name)?.find(
    (file) => file.path === `guards/${name}.test.ts`,
  )?.contents;
  return typeof contents === 'string' ? contents : undefined;
};

/**
 * What `x new` writes into `guards/`: no guard at all — every shipped one runs from the installed
 * framework (`guards-built-in.ts`) — only `guards/shipped.json`, whose presence opts the app into
 * that and whose rows are its severities. The app's own guards join it from `x g guard <name>`.
 */
export const scaffoldGuardFiles = (): readonly GeneratedFile[] => [
  {
    path: 'guards/shipped.json',
    contents: `${JSON.stringify({ severity: Object.fromEntries(STRICT_FROM_NEW.map((name) => [name, 'error'])) }, null, 2)}\n`,
  },
];
