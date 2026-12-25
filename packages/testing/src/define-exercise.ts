// `defineExercise({ publishPost: { input, actor }, sendInvoice: { off: 'why' } })`: an app's ONE
// declaration of each primitive's exercise, read by `x exercise` and every `.contract({ exercise })`.
// A blank `off` is refused at declaration, an unknown name when the pass runs. A key is a bare name
// or a kind-qualified one (`'job:eraseAccount'`), which wins over the bare name for its kind.

import type { ExerciseActorOptions, ExerciseOffOptions } from '@ultimat3/action';
import { finiteCount, renderCauseValue, renderFixLiteral, UltimateError } from '@ultimat3/core';
import type { RouteExerciseOverride } from './define-exercise-routes';
import { checkEmptyWhy, routeEntries } from './define-exercise-routes';
import type { ExerciseSetup } from './exercise-setup';
import type { ExerciseStatementCeiling } from './exercise-statement-ceiling';
import type { SeedFactory } from './seed-graph-plan';

/**
 * 39's option type — `{ actor, input?, runs? }` or `{ off: '<reason>' }` — and the pass's own
 * `statements: { max, why }`: the ceiling one call is held to, `STATEMENTS_MAX` when omitted; and
 * `empty: '<why>'`: why a reach with no statement and no effect is right (`X_EXERCISE_EMPTY_REACH`);
 * and `globalUsers: '<why>'`: why every tenant may read the framework's `x_users` through it, which
 * no entity declares and so none can say `global` of. Without it, another tenant's user is a leak.
 */
export type ExerciseOverride =
  | (ExerciseActorOptions & {
      readonly statements?: ExerciseStatementCeiling;
      readonly empty?: string;
      readonly globalUsers?: string;
    })
  | ExerciseOffOptions;

/**
 * What `defineExercise` returns: the overrides, by primitive name. Read by `runExercisePass` and,
 * structurally, by `.contract({ exercise })` (`define-exercise.test.ts` pins the assignability).
 */
export interface ExerciseOverrides {
  readonly kind: 'exercise-overrides';
  readonly entries: ReadonlyMap<string, ExerciseOverride>;
  /** The entity an actor is a row of, by name: its id is bound to a seeded row. */
  readonly actorEntity?: string;
  /** The column of that entity whose value IS the actor's id (`memberships.userId`); else its key. */
  readonly actorColumn?: string;
  /** By entity name: the pass's graph builds those rows with them (`seedGraph`'s `factories`). */
  readonly factories?: Readonly<Record<string, SeedFactory>>;
  /** The app's hooks, run once each, in order, inside the pass's sealed room (`exercise-setup.ts`). */
  readonly setup?: ExerciseSetup | readonly ExerciseSetup[];
  /** Each route load's entry, by URL pattern (`define-exercise-routes.ts`). */
  readonly routes?: ReadonlyMap<string, RouteExerciseOverride>;
}

/** The three kinds an entry may be qualified by. */
export type ExerciseKind = 'action' | 'query' | 'job';

/** `'job:eraseAccount'`: the key that names one kind's primitive when another shares its name. */
export const exerciseEntryKey = (kind: ExerciseKind, name: string): string => `${kind}:${name}`;

/**
 * The entry `kind` `name` runs with: its qualified key's, else its bare name's. An action and a job
 * sharing a name each read their own — the bare key alone fed one's input to the other.
 */
export function overrideFor(
  overrides: ExerciseOverrides | undefined,
  kind: ExerciseKind,
  name: string,
): ExerciseOverride | undefined {
  return overrides?.entries.get(exerciseEntryKey(kind, name)) ?? overrides?.entries.get(name);
}

/** What the whole pass needs to know of the app, beside the per-primitive entries. */
export interface ExerciseAppOptions {
  /**
   * The entity whose rows ARE the app's actors (`members`, `users`): each actor's id becomes a
   * seeded row's key in its own tenant, so a handler writing `ctx.actor.id` into a foreign key
   * writes a row that exists. `{ entity, column }` names the column that holds the user instead
   * (`{ entity: membership, column: 'userId' }`). Omitted, a deterministic uuid per role and tenant.
   */
  readonly actor?:
    | { readonly $name: string }
    | { readonly entity: { readonly $name: string }; readonly column: string };
  /**
   * By entity name, `seedGraph`'s own option: a table whose rows a generated value cannot satisfy
   * (an `invariant` across columns) is built by the app's `defineFactory`. An unknown name is
   * refused when the pass runs.
   */
  readonly factories?: Readonly<Record<string, SeedFactory>>;
  /**
   * Run in the exercise process once the network is sealed, before the first row: install the
   * `mockFetch` routes or `cassette()` your vendor-calling handlers need, so they run for real.
   * What it returns (a cassette, any `Disposable`) is disposed after the pass. `allowHost` here is
   * `X_EXERCISE_SETUP_UNSEALED` — the pass never sends a call out. An array runs in order and is
   * disposed in reverse; one that throws disposes those that already ran.
   */
  readonly setup?: ExerciseSetup | readonly ExerciseSetup[];
  /**
   * By URL pattern (`x routes`), what a route's `load` runs with: `params`, `actor`, `statements`,
   * `empty` or `off` (`define-exercise-routes.ts`). An unknown pattern is refused when the pass runs.
   */
  readonly routes?: Readonly<Record<string, RouteExerciseOverride>>;
}

/** `X_CONTRACT_EXERCISE_UNDECLARED`, 39's code for the same silence: an `off` with no reason. */
const blankReason = (name: string): UltimateError =>
  new UltimateError({
    code: 'X_CONTRACT_EXERCISE_UNDECLARED',
    cause: `defineExercise() turns ${renderCauseValue(name)} off with a blank reason, so the skip is silent`,
    fix: `defineExercise({ ${renderFixLiteral(name, '<name>')}: { off: '<why this primitive cannot run in the exercise pass>' } })   # in apps/web/exercise.ts`,
  });

/** The same silence for a ceiling: `statements: { max }` with no stated reason to move it. */
const blankCeiling = (name: string): UltimateError =>
  new UltimateError({
    code: 'X_CONTRACT_EXERCISE_UNDECLARED',
    cause: `defineExercise() moves the statement ceiling of ${renderCauseValue(name)} with a blank why, so the exception is silent`,
    fix: `defineExercise({ ${renderFixLiteral(name, '<name>')}: { statements: { max: <n>, why: '<why one call sends that many>' } } })   # in apps/web/exercise.ts`,
  });

/** And for a directory: `globalUsers` with no stated reason to show every tenant's users. */
const blankGlobal = (name: string): UltimateError =>
  new UltimateError({
    code: 'X_CONTRACT_EXERCISE_UNDECLARED',
    cause: `defineExercise() lets every tenant read x_users through ${renderCauseValue(name)} with a blank globalUsers, so the exception is silent`,
    fix: `defineExercise({ ${renderFixLiteral(name, '<name>')}: { globalUsers: '<why every tenant may read a user through it>' } })   # in apps/web/exercise.ts`,
  });

/** The entry's ceiling, held to a whole count ≥ 1 and a stated reason. */
const checkCeiling = (name: string, override: ExerciseOverride): void => {
  if ('off' in override || override.statements === undefined) return;
  finiteCount('defineExercise()', `${name}.statements.max`, override.statements.max, 1);
  const { why } = override.statements;
  // Typed, but an untyped `exercise.ts` can omit it: absent is as silent as blank.
  if (typeof why !== 'string' || why.trim().length === 0) throw blankCeiling(name);
};

export function defineExercise(
  overrides: Readonly<Record<string, ExerciseOverride>>,
  app: ExerciseAppOptions = {},
): ExerciseOverrides {
  const entries = new Map<string, ExerciseOverride>();
  // `Object.entries`, never `for in`: an inherited key is not a declaration.
  for (const [name, override] of Object.entries(overrides)) {
    if ('off' in override && override.off.trim().length === 0) throw blankReason(name);
    checkCeiling(name, override);
    if (!('off' in override)) {
      const at = renderFixLiteral(name, '<name>');
      checkEmptyWhy(
        name,
        override.empty,
        `defineExercise({ ${at}: { empty: '<why it reads nothing>' } })`,
      );
      if (override.globalUsers?.trim().length === 0) throw blankGlobal(name);
    }
    entries.set(name, override);
  }
  return Object.freeze({
    kind: 'exercise-overrides',
    entries,
    ...(app.actor === undefined
      ? {}
      : 'entity' in app.actor
        ? { actorEntity: app.actor.entity.$name, actorColumn: app.actor.column }
        : { actorEntity: app.actor.$name }),
    ...(app.factories === undefined ? {} : { factories: app.factories }),
    ...(app.setup === undefined ? {} : { setup: app.setup }),
    ...(app.routes === undefined ? {} : { routes: routeEntries(app.routes) }),
  });
}

/**
 * Every override names a registered action, query or job — bare, or qualified by the kind it is
 * registered as — checked when the pass runs, because that is when the registries are full.
 * `X_DECLARATION_UNKNOWN`, the code an unknown name answers everywhere else; the cause lists what
 * IS registered so the typo is visible.
 */
export function assertOverridesKnown(
  overrides: ExerciseOverrides | undefined,
  registered: readonly { readonly kind: ExerciseKind; readonly name: string }[],
): void {
  const keys = new Set(
    registered.flatMap(({ kind, name }) => [name, exerciseEntryKey(kind, name)]),
  );
  const unknown = [...(overrides?.entries.keys() ?? [])].filter((key) => !keys.has(key)).sort();
  if (unknown.length === 0) return;
  const known = new Set(registered.map(({ name }) => name));
  throw unknownDeclaration(unknown, known, 'defineExercise() overrides');
}

/** One unknown-name refusal for an override and for `only`, so both read the same. */
export function unknownDeclaration(
  names: readonly string[],
  known: ReadonlySet<string>,
  where: string,
): UltimateError {
  const listed = [...known].sort();
  return new UltimateError({
    code: 'X_DECLARATION_UNKNOWN',
    cause: `${where} name ${names.map((name) => renderCauseValue(name)).join(', ')}, which no registered action, query or job is called (registered: ${listed.length === 0 ? 'none' : renderCauseValue(listed.join(', '))})`,
    fix: 'x actions list --json   # or x queries list --json / x jobs list --json; rename or remove the entry in apps/web/exercise.ts',
    meta: { unknown: names, registered: listed },
  });
}
