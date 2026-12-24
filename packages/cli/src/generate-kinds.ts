// Which generators exist, and how one is named on a command line. Split from `cmd-generate.ts`
// because "what a generator emits" and "which spelling reaches it" are two jobs — and the file
// that held both had reached the 500-line ceiling, one generator short of failing its own gate.

import { nearestName } from '@ultimat3/core';
import {
  BadFlagError,
  MissingPositionalError,
  MissingSubcommandError,
  UnknownCommandError,
} from './errors';
import { factoryWithoutGenerator } from './generate-factories';
import { quoteArg } from './shell-quote';
import type { Surface } from './templates';
import { camel, kebab } from './templates/naming';

export const GENERATORS = [
  'resource',
  'action',
  'mutator',
  'backfill',
  // Five primitive factories, each its one call in the feature's `jobs/`. Which factories have a
  // generator, and why the rest have none, is `FACTORY_GENERATORS` (`generate-factories.ts`).
  'cron-job',
  'purge',
  'webhook-receiver',
  'export-rows',
  'import-rows',
  'job',
  'route',
  'policy',
  'entity',
  'query',
  'task',
  'island',
  'admin:page',
  'guard',
  'sign-in',
  // The member invite over `defineMemberInvite`: one per app, no `<name>` (`generate-invite.ts`).
  'invite',
  'chart-alerts',
  'chart-dashboard',
  'app',
  'package',
] as const;

export type Generator = (typeof GENERATORS)[number];

/**
 * A resource slice is app-surface by construction: it ships a live query, a form with a signal,
 * two actions and a policy, and `site/` is the 0kb, never-hydrated surface that may not import
 * `app/`. The documented shape is the slice in `app/` plus a separate public route
 * (`docs/architecture/15-adding-a-feature.md`), so the flag is refused before anything is written
 * rather than emitting a slice that fails the app's own budget and boundary gates.
 */
export function assertSurfaceSupported(kind: Generator, surface: Surface, name: string): void {
  if (kind !== 'resource' || surface !== 'site') return;
  throw new BadFlagError({
    flag: 'surface',
    command: 'g resource',
    reason: 'a resource slice is app-surface — site/ ships 0kb JS and may not import app/',
    // The caller's own name, not `<name>`: a `fix:` is copied and run verbatim, and `x g resource
    // <name>` is a shell redirect (`bash: name: No such file or directory`), not a command.
    fix: `x g resource ${quoteArg(name)} && x g route ${quoteArg(name)} --surface site`,
  });
}

/**
 * `--live` is the query generator's. A resource slice already ships a live list query, so the flag
 * on any other generator changed nothing — and a flag accepted and ignored is a second spelling of
 * the same command that an agent then believes did something.
 */
export function assertLiveSupported(kind: Generator, live: boolean, name: string): void {
  if (!live || kind === 'query') return;
  const query = `x g query ${quoteArg(`${name}-feed`)} --feature ${quoteArg(name)} --live`;
  throw new BadFlagError({
    flag: 'live',
    command: `g ${kind}`,
    reason:
      kind === 'resource'
        ? "--live is the query generator's: a resource slice already ships a live list query"
        : "--live is the query generator's: it declares a query live",
    // A slice being made has no table to read yet, so the query alone was X_FEATURE_UNKNOWN.
    fix:
      kind === 'resource'
        ? `x g resource ${quoteArg(name)}   # with the columns typed, less --live; a second live read, once it is there: ${query}`
        : query,
  });
}

/** What the caller typed after the generator: its `<name>` and `--feature`, when given. */
export interface TypedRest {
  readonly name?: string | undefined;
  readonly feature?: string | undefined;
}

/**
 * Words other tools use for what a generator here writes. Read before the nearest name: `page` is
 * two edits from `purge` and `api` one from `app`, and each wrote something nobody asked for.
 */
const MEANT: ReadonlyMap<string, Generator> = new Map([
  ['page', 'route'],
  ['view', 'route'],
  ['model', 'entity'],
  ['table', 'entity'],
  ['schema', 'entity'],
  ['endpoint', 'action'],
  ['api', 'action'],
  ['cron', 'cron-job'],
  ['worker', 'job'],
  ['component', 'island'],
]);

/** What an app writes by hand, and the page that shows it: no generator is near enough to name. */
const BY_HAND: ReadonlyMap<string, { readonly why: string; readonly docs: string }> = new Map(
  ['mail', 'mailer', 'email'].map((word) => [
    word,
    {
      why: 'a mail has no generator: defineMail() is written by hand, in the slice that sends it',
      docs: 'docs mail.mail',
    },
  ]),
);

/** One shell word, unquoted: a name or slice that would need quoting is not reused as typed. */
const ONE_WORD = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/**
 * The rest of the near-miss's line: the caller's own name (and slice) when they paste as one word,
 * else the generator's example. `x g acton foo` answered `x g action publish-post --feature post`,
 * which in a scaffold holding `post` writes an action nobody asked for.
 */
const retyped = (kind: Generator, typed: TypedRest): string => {
  if (typed.name === undefined || !ONE_WORD.test(typed.name)) return exampleName(kind);
  const feature = typed.feature !== undefined && ONE_WORD.test(typed.feature);
  return feature ? `${typed.name} --feature ${typed.feature}` : typed.name;
};

/**
 * The generator a spelling reaches, or a refusal that leads with the one it is nearest.
 *
 * The lead used to be the literal `g resource`, whatever was typed: `x g rout x` — one edit from
 * `route` — answered `fix: x g resource`, the WRONG PRIMITIVE, and one that refuses in turn
 * because it carries no `<name>`. `nearestName` is what `parse.ts` already does with a mistyped
 * command, over this file's own list.
 *
 * Two rules hold the fix line to a command that runs. A near miss is completed with the name the
 * caller typed (`retyped`), else that generator's own `EXAMPLE_NAME` — never a `<name>`, because
 * `x g route <name>` pasted into a shell is a redirect.
 * A word near NOTHING gets `x help g` rather than an invented lead — the same rule `parse.test.ts`
 * pins for a command that resembles nothing, and the reason `nearestName` is never asked about an
 * ABSENT kind: the empty string is within the cutoff of `job`, so `x g` would "suggest" a
 * generator nobody typed.
 *
 * And a THIRD rule, for the word that is not there at all: no generator is a missing subcommand,
 * never an unknown command — see the branch below.
 */
export function readKind(raw: string | undefined, typed: TypedRest = {}): Generator {
  const kinds: readonly string[] = GENERATORS;
  if (raw !== undefined && kinds.includes(raw)) return raw as Generator;
  // A MISSING generator is not an unknown command. `x g --json` answered `X_CLI_UNKNOWN_COMMAND:
  // "x g" is not a command` — false, and it sends an agent hunting a typo it did not make: `g` is
  // in `x help`, the parser reaches it, and `x g route foo` runs. The same argument `readName`
  // makes below about the missing `<name>`, one word earlier. `MissingSubcommandError` because
  // the generator is a closed vocabulary the caller did not choose from — its cause lists every
  // one, which is the answer to "which of these did I leave out"; the near-miss reader below is
  // deliberately never asked about an absent word, since the empty string is within `job`'s
  // cutoff and would "suggest" a generator nobody typed.
  if (raw === undefined) throw new MissingSubcommandError({ command: 'g', known: GENERATORS });
  const byHand = BY_HAND.get(raw);
  if (byHand !== undefined) {
    throw new UnknownCommandError({
      path: `g ${raw}`,
      known: GENERATORS,
      suggestion: byHand.docs,
      why: byHand.why,
    });
  }
  const decided = factoryWithoutGenerator(raw);
  const near = MEANT.get(raw) ?? nearestName(raw, kinds);
  const suggestion = GENERATORS.find((kind) => kind === near);
  throw new UnknownCommandError({
    path: `g ${raw}`.trim(),
    known: GENERATORS,
    suggestion:
      suggestion === undefined ? 'help g' : `g ${suggestion} ${retyped(suggestion, typed)}`,
    ...(decided === undefined
      ? {}
      : { why: `${decided.factory}() has no generator: ${decided.none}` }),
  });
}

/** Two surfaces, spelled exactly. A typo that fell through to `app` would scaffold the wrong one. */
export function readSurface(raw: string | undefined, kind: Generator, name: string): Surface {
  if (raw === undefined || raw === 'app') return 'app';
  if (raw === 'site') return 'site';
  throw new BadFlagError({
    flag: 'surface',
    command: 'g',
    reason: `"${raw}" is not a surface (site, app)`,
    fix: `x g ${quoteArg(kind)} ${quoteArg(name)} --surface app`,
  });
}

/**
 * The missing `<name>` positional. It used to throw `X_CLI_UNKNOWN_COMMAND` — for a command form
 * that IS known — with `fix: "x g route <name>"`, which pasted into a shell is a redirect
 * (`bash: name: No such file or directory`). The code now says what is actually wrong, and the fix
 * is a command that runs.
 */
export function readName(raw: string | undefined, kind: Generator): string {
  if (raw === undefined) {
    throw new MissingPositionalError({
      command: `g ${kind}`,
      positional: 'name',
      example: exampleFor(kind),
    });
  }
  // A route's name IS its URL: `x g route casos/[id]/notificar` writes the page under the
  // directory that serves it. Every other generator's name is one directory segment.
  if (kind === 'route') return readRoutePath(raw);
  refusePath(raw, 'name', kind);
  refuseNonAscii(raw, kind);
  refuseUnsafeCharacter(raw, kind);
  refuseBadIdentifier(raw, kind);
  // A plural name is refused on the PLAN (`generate-plural.ts`): which kinds pluralise it into a
  // table is a fact about the files they write, not a list kept here.
  return raw;
}

/**
 * Every derived spelling keeps `[a-zA-Z0-9]` and drops the rest as a separator, so a letter
 * outside ASCII vanished: `x g entity Über` wrote `ber`. Refused, with the name folded to ASCII.
 */
function refuseNonAscii(raw: string, kind: Generator): void {
  if (!/[^\p{ASCII}]/u.test(raw)) return;
  const folded = kebab(raw.normalize('NFKD').replace(/[^\p{ASCII}]/gu, ''));
  throw new BadFlagError({
    flag: 'name',
    command: `g ${kind}`,
    reason: `"${raw}" holds a letter outside ASCII, and every file, identifier and table name the generator derives from it keeps ASCII letters and digits only`,
    fix: folded === '' ? exampleFor(kind) : ['x g', kind, folded].join(' '),
  });
}

/** A static segment, or `[param]` / `[...rest]` — the directory convention `x routes` reads. */
const ROUTE_SEGMENT = /^(?:[A-Za-z0-9][A-Za-z0-9_-]*|\[(?:\.\.\.)?[A-Za-z][A-Za-z0-9_-]*\])$/;

/**
 * `x g route` refused any path until 22.4, so a nested or dynamic page (`casos/[id]/notificar`)
 * had to be generated flat and moved by hand — and the move is where the generated test's URL and
 * the directory stopped agreeing. Each segment is checked on its own, which is also the traversal
 * guard: `..`, `.`, an empty segment and a backslash are not segments this pattern admits.
 */
function readRoutePath(raw: string): string {
  const segments = raw.replace(/^\/+/, '').split('/');
  const bad = segments.find((segment) => !ROUTE_SEGMENT.test(segment));
  if (bad === undefined) return raw.replace(/^\/+/, '');
  throw new BadFlagError({
    flag: 'name',
    command: 'g route',
    reason: `"${raw}" has the segment "${bad}", and a route segment is a word (a-z, 0-9, -, _) or [param] / [...rest]`,
    fix: 'x g route posts/[slug] --surface site',
  });
}

/** `--feature`, refused where it is a path: it is a DIRECTORY under the surface, one segment. */
export function readFeature(raw: string | undefined, kind: Generator): string | undefined {
  if (raw !== undefined) refusePath(raw, 'feature', kind);
  return raw;
}

/** A name is one directory segment: `x g action ../../../evil` wrote outside `apps/`. */
function refusePath(raw: string, flag: string, kind: Generator): void {
  if (!/[\\/]/.test(raw) && raw.trim() !== '..' && raw.trim() !== '.') return;
  throw new BadFlagError({
    flag,
    command: `g ${kind}`,
    reason: `"${raw}" is a path, and a generator ${flag} is one directory segment under the surface`,
    fix: exampleFor(kind),
  });
}

/**
 * Letters, digits and the three separators every derived spelling folds away. The identifier check
 * reads `camel(raw)`, which DROPS a quote, so `posts' + process.exit(7) + '` passed it while
 * templates still spliced the raw name into a string literal: code in a module the app imports at
 * boot. Refused here, before any template sees it; the fix is the kebab spelling.
 */
const NAME_CHARACTERS = /^[A-Za-z0-9 _-]+$/;

function refuseUnsafeCharacter(raw: string, kind: Generator): void {
  if (NAME_CHARACTERS.test(raw)) return;
  const safe = kebab(raw);
  throw new BadFlagError({
    flag: 'name',
    command: `g ${kind}`,
    // `JSON.stringify`, not `"${raw}"`: the rejected value is the one holding quotes and newlines.
    reason: `${JSON.stringify(raw)} holds a character outside letters, digits, space, "_" and "-", and the name is written into generated source and file names`,
    fix: safe === '' ? exampleFor(kind) : ['x g', kind, safe].join(' '),
  });
}

/** Strict-mode reserved words: `export const delete = …` does not parse. */
const RESERVED = new Set(
  (
    'break case catch class const continue debugger default delete do else enum export extends ' +
    'false finally for function if import in instanceof new null return super switch this throw ' +
    'true try typeof var void while with yield let static implements interface package private ' +
    'protected public await arguments eval'
  ).split(' '),
);

/**
 * The name becomes `camel(name)` in emitted source, so it has to be an identifier there: not a
 * reserved word, not starting with a digit. The fix is the same run with a name that is one — the
 * kind appended to a reserved word, prepended to a leading digit.
 */
function refuseBadIdentifier(raw: string, kind: Generator): void {
  const identifier = camel(raw);
  const digit = /^[0-9]/.test(identifier);
  if (identifier !== '' && !digit && !RESERVED.has(identifier)) return;
  const noun = kind.split(':').at(-1) ?? kind;
  const suggestion = digit ? `${noun}-${kebab(raw)}` : `${kebab(raw)}-${noun}`;
  throw new BadFlagError({
    flag: 'name',
    command: `g ${kind}`,
    reason: `"${raw}" becomes the identifier "${identifier}" in generated source, which ${digit ? 'starts with a digit' : identifier === '' ? 'is empty' : 'is a reserved word'}`,
    // Joined, never spliced: the suggestion is kebab output, and the rule reads the shape.
    fix: ['x g', kind, suggestion].join(' '),
  });
}

/**
 * The one read of `EXAMPLE_NAME`, and it is guarded: `kind` is a validated union today, which is
 * the argument every instance `scripts/proto-index.ts` reports had before it stopped being true —
 * a `Record` object literal answers an `Object.prototype` member for a key nobody declared, and
 * this string is pasted into a shell. Two callers, one read.
 */
const exampleName = (kind: Generator): string =>
  Object.hasOwn(EXAMPLE_NAME, kind) ? EXAMPLE_NAME[kind] : '<name>';

const exampleFor = (kind: Generator): string => `x g ${kind} ${exampleName(kind)}`;

/**
 * `resource:verb`, or nothing is written. `--permission` reaches the generated page in three
 * places — the `permissions:` array, a `definePermissions()` call and a `PermissionRegistry`
 * augmentation — and `@ultimat3/policy`'s `Permission` type is `${string}:${string}`, so
 * `x g admin:page ops --permission ops` used to emit a page that does not compile. A quote or a
 * space is refused for the same reason one step earlier: the value is spliced into a string
 * literal in emitted source, and neither is a permission any app declares.
 *
 * Two segments or MORE: `admin:blog:write` is a `${string}:${string}` like any other, an app's
 * staff console declares its permissions that way, and one colon exactly refused every one of them
 * — the page was then generated under `blog:write` and renamed by hand in three places. An empty
 * segment (`ops::read`, `ops:`) is still no permission.
 *
 * It cannot ask whether the app DECLARES the permission — `x g` writes files against a root, it
 * never loads the app, and an app that will not import is exactly when a generator is reached for.
 * The generated page declaring it is what closes that half (`templates/admin-page.ts`).
 */
const PERMISSION_SHAPE = /^[a-z0-9][a-z0-9_.-]*(?::[a-z0-9*][a-z0-9_.*-]*)+$/i;

export function readPermission(raw: string | undefined, kind: Generator): string | undefined {
  if (raw === undefined || PERMISSION_SHAPE.test(raw)) return raw;
  throw new BadFlagError({
    flag: 'permission',
    command: 'g',
    reason: `expects a permission of the form <resource>:<verb> — or namespaced, <area>:<resource>:<verb> — got "${raw}"`,
    fix: `${exampleFor(kind)} --permission ops:read`,
  });
}

/** One runnable example per generator, so the `fix:` is a command and not a shape. */
const EXAMPLE_NAME: Readonly<Record<Generator, string>> = {
  resource: 'invoice',
  action: 'publish-post --feature post',
  mutator: 'rename-post --feature post',
  backfill: 'backfill-slugs',
  'cron-job': 'nightly-report',
  purge: 'purge-retained',
  'webhook-receiver': 'billing-events',
  'export-rows': 'export-posts --feature post',
  'import-rows': 'import-posts --feature post',
  job: 'send-digest',
  route: 'posts',
  policy: 'post',
  entity: 'post',
  query: 'recent-posts',
  task: 'nightly-digest',
  island: 'counter',
  'admin:page': 'ops',
  guard: 'migration-safety',
  // Sign-in takes no name: its "example" is the flag that picks a shape, so the line still runs.
  'sign-in': '--password',
  // No name and no flag: the example is the bare command, and `--json` keeps the line runnable.
  invite: '--json',
  // No name either: an app has one chart. `--print` runs with or without one.
  'chart-alerts': '--print',
  'chart-dashboard': '--print',
  // A workspace: `apps/admin`, `packages/domain`.
  app: 'admin',
  package: 'domain',
};
