// The modules a feature slice owns — `entity.ts`, `repo.ts`, `policy.ts`, `errors.ts` — composed by
// every generator that imports one. `x g resource` already wrote them by composing `entityFiles` +
// `policyFiles`; the five generators that write *into* a slice imported the same files and wrote
// none of them, so each emitted TS2307 in any slice a resource had not been run in first.

import { stripComments } from '@ultimat3/core';
import { entitiesIn } from '../entity-source';
import { layoutFree } from '../source-layout';
import { adminCatalogFiles } from './admin-catalog';
import type { FeatureTarget } from './entity';
import { entityFiles } from './entity';
import type { GeneratedFile, NameSet } from './naming';
import { names } from './naming';
import { ORG_WRITE_RULE, policyFiles } from './policy';
import type { RowShape } from './row-shape';
import { DEFAULT_COLUMNS, isDefaultColumns, readRowShape } from './row-shape';

/**
 * Which slice modules a generator's own source imports. Named per generator rather than emitted as
 * one fixed set: a job imports `../repo` and evaluates no policy, and a generated `policy.ts` it
 * never reads is a file an author has to read before deleting.
 *
 * `'entity'` is the pair, not the file: `repo.ts` imports `./entity` for its row type, so emitting
 * one without the other moves the unresolved import rather than closing it.
 */
export type SliceModule = 'entity' | 'policy' | 'errors';

/** The feature's own code, derived once. */
const notFoundCode = (feature: NameSet): string =>
  `X_${feature.kebab.toUpperCase().split('-').join('_')}_NOT_FOUND`;

/**
 * The emitted `fix:` cites `x queries list`, and which command it cites is the whole point: a
 * scaffolded app runs the same `errors` step this repo does, so a fix naming a command the build
 * does not ship writes a fresh X_ERROR_FIX_INVALID into the app on every `x g action`. It cited
 * `x db studio`, then planned and exiting X_NOT_IMPLEMENTED (it left the registry 2026-11-15) —
 * the generator was breaking the one rule it exists to demonstrate. `x queries list` ships, and a
 * read is where a caller gets an id that exists.
 */
const errorsSource = (feature: NameSet): string => {
  const errorCode = notFoundCode(feature);
  return `// The ${feature.kebab} feature's X_* codes. Never throw a bare Error: an agent reading the failure
// needs the code, the cause and the exact command that fixes it.

import { defineError } from '@ultimat3/core/page';

// One declaration: the title, the 404 a response answers, and the class a service throws. No
// \`docs:\` — it resolves from the code's registered descriptor, so the link has one home.
export const ${feature.pascal}NotFoundError = defineError<{ readonly id: string }>({
  code: '${errorCode}',
  title: 'no such ${feature.kebab}',
  status: 404,
  cause: (input) => \`no ${feature.kebab} with id \${input.id}\`,
  fix: 'x queries list --json, then pass an id the ${feature.kebab} read returns',
});
`;
};

/**
 * Re-tags a slice module as one the writer may skip. The byte-carrying variant is passed through
 * untouched rather than cast: only the scaffolded app icon carries bytes and no slice module is a
 * PNG, so a future one would be a visible hard write instead of a silent claim it was checked.
 */
const ifAbsent = (files: readonly GeneratedFile[]): readonly GeneratedFile[] =>
  files.map((file) =>
    typeof file.contents === 'string'
      ? { path: file.path, contents: file.contents, merge: 'if-absent' as const }
      : file,
  );

/**
 * The slice modules `needs` names, in the order a reader meets them: the table, then the authz,
 * then the failures. Named from `target.feature` and never from the primitive's own name — the
 * generated `import { InvoiceNotFoundError } from '../errors'` is the feature's type, not
 * `send-invoice`'s.
 */
export function sliceFoundation(
  target: FeatureTarget,
  needs: readonly SliceModule[],
  /** Every locale the planted entity's admin labels ship for. Defaults to `['en']`. */
  locales?: readonly string[],
  /** The slice's entity names no tenant, so a planted policy holds no org rule. */
  shape: { readonly singleTenant?: boolean } = {},
): readonly GeneratedFile[] {
  const feature = names(target.feature);
  const dir = `${target.surfaceDir}/${target.feature}`;
  return [
    ...ifAbsent([
      ...(needs.includes('entity') ? entityFiles(target.feature, target) : []),
      ...(needs.includes('policy') ? policyFiles(target.feature, target, shape) : []),
      ...(needs.includes('errors')
        ? [{ path: `${dir}/errors.ts`, contents: errorsSource(feature) }]
        : []),
    ]),
    // A planted entity joins the typed handle, and an entity in the handle IS an admin screen —
    // so it gets the labels `x g entity` writes for one, or its nav entry renders a missing-key
    // marker. A catalog MERGE, never `if-absent`: a key already there keeps the value it has.
    ...(needs.includes('entity') ? adminCatalogFiles(target.feature, target, locales) : []),
  ];
}

/** One `export const <binding> = entity('<table>', …)` an `entity.ts` declares. */
export interface DeclaredEntity {
  readonly binding: string;
  readonly table: string;
}

/** Every entity a slice's `entity.ts` exports, in source order, comments masked. */
export const declaredEntities = (source: string): readonly DeclaredEntity[] =>
  entitiesIn(source).flatMap(({ binding, table }) =>
    binding === undefined || table === undefined ? [] : [{ binding, table }],
  );

/** Every table an `entity.ts` names, exported or not: what a refusal lists. */
export const declaredTables = (source: string): readonly string[] =>
  entitiesIn(source).flatMap(({ table }) => (table === undefined ? [] : [table]));

/**
 * The entity a slice's `entity.ts` declares when it is NOT the one this generator would write for
 * `feature` — `shortLink`/`short_links` in a `shortlink/` slice, whose scaffold is
 * `shortlink`/`shortlinks`. A foundation planted around it is a `repo.ts` reading a table and a row
 * type nothing declares. `undefined` when there is no file, the file declares the scaffold's, or it
 * declares nothing this can read.
 */
export function foreignSliceEntity(
  feature: string,
  sliceEntity: string | undefined,
): DeclaredEntity | undefined {
  if (sliceEntity === undefined) return undefined;
  const own = names(feature);
  const declared = declaredEntities(sliceEntity);
  if (declared.some((one) => one.binding === own.camel && one.table === own.table))
    return undefined;
  // Nothing readable is "cannot tell", and a slice is never refused on a guess.
  return declared[0];
}

/**
 * Whether the slice's `entity.ts` is there and names no tenant: no `tenant:` key but `'none'`, no
 * `.tenant()` column, and no column named `orgId` — the three ways `resolveTenantColumn` turns
 * tenancy on, inference included, so deleting `tenant: 'orgId'` alone is still a tenant-scoped row.
 * Absent is NOT this: a slice with no entity has decided nothing, and keeps the default shape.
 */
export function sliceHasNoTenant(sliceEntity: string | undefined): boolean {
  if (sliceEntity === undefined) return false;
  const code = stripComments(sliceEntity);
  if (/\btenant\s*:\s*(['"`])none\1/.test(code)) return true;
  return !/\btenant\s*:|\.tenant\(|\borgId\s*:/.test(code);
}

/**
 * Whether a slice's `policy.ts` decides on an org the input names — `input.orgId`, or the
 * `<Feature>Scope` a scaffolded `can<…>` types its input with. An action dropping `orgId` from its
 * input would not compile against that rule, and at runtime the rule could only deny.
 */
export const policyReadsOrg = (source: string): boolean =>
  /\binput\??\.orgId\b|\bcan<\s*\w+Scope\b/.test(stripComments(source));

/** The exported names an `export { a, b as c }` list declares — `c`, never `b`. */
const listedExports = (code: string): readonly string[] =>
  [...code.matchAll(/\bexport\s*\{([^}]*)\}/g)].flatMap((match) =>
    (match[1] ?? '')
      .split(',')
      .map(
        (entry) =>
          entry
            .trim()
            .split(/\s+as\s+/)
            .at(-1)
            ?.trim() ?? '',
      )
      .filter((entry) => entry !== ''),
  );

/**
 * Whether `source` — a slice module as it stands on the app's disk — exports the VALUE `name`.
 * Read at generation time because assuming it was measured: `x g action` into one adopter's
 * `fleet` slice wrote `import { FleetNotFoundError } from '../errors'` into a slice whose
 * `errors.ts` declared `HostNotFoundError` and `SessionNotFoundError` and no `FleetNotFoundError`.
 * The file failed at import — and because `x db gen` and `x manifest` load every module, one
 * generated-and-not-yet-edited action made both refuse to run.
 *
 * Comments are masked first: `// TODO: add FleetNotFoundError` is not an export. A `type` or an
 * `interface` of that name is not one either — the generated code constructs it.
 */
export function sliceExports(source: string, name: string): boolean {
  const code = stripComments(source);
  // `(?:async\s+)?` before `function`: an `export async function byId` — every repo function
  // `x g entity` scaffolds — matched neither this nor `listedExports`, so a caller checking for
  // `byId`/`list` on a real repo.ts always read `false`. `async` has no meaning before
  // `class`/`const`/`let`/`var`/`enum`, so it is scoped to `function` only.
  const declared = new RegExp(
    `\\bexport\\s+(?:abstract\\s+)?(?:class|const|let|var|(?:async\\s+)?function|enum)\\s+${name}\\b`,
  );
  return (
    declared.test(code) || listedExports(code).includes(name) || destructured(code).includes(name)
  );
}

/** The names an `export const { a, b: c } = …` declares — `a` and `c`, never `b`. */
const destructured = (code: string): readonly string[] =>
  [...code.matchAll(/\bexport\s+(?:const|let|var)\s*\{([^}]*)\}\s*=/g)].flatMap((match) =>
    (match[1] ?? '')
      .split(',')
      .map((entry) => (entry.split(':').at(-1) ?? '').split('=')[0]?.trim() ?? '')
      .filter((entry) => entry !== ''),
  );

const STAR = /\bexport\s*\*\s*from\s*['"]([^'"]+)['"]\s*;?/g;

/**
 * `source` with each `export * from '<specifier>'` replaced by the module `read` answers for it —
 * ONE level, which is what a slice's barrel is. A specifier `read` cannot answer (a package, a
 * missing file) is left as it stands, and that leftover is what `exportsUnknown` reports.
 */
export function inlineReexports(
  source: string,
  read: (specifier: string) => string | undefined,
): string {
  return stripComments(source).replace(STAR, (statement: string, specifier: string) => {
    const inner = read(specifier);
    // Its own `export *` lines are dropped rather than followed: one level, and a module that
    // re-exports further is "cannot tell" only if THIS file still says so.
    return inner === undefined ? statement : stripComments(inner).replace(STAR, '');
  });
}

/** Whether `source` re-exports a module nobody read: what it exports cannot be known from here. */
export const exportsUnknown = (source: string): boolean => {
  const code = stripComments(source);
  return /\bexport\s*\*\s*from\b/.test(code) || nestedPattern(code);
};

/**
 * Whether an exported destructuring pattern is one the flat reader above cannot spell: a nested
 * object or array pattern, or a rest element. Its names are then UNKNOWN — never "missing".
 */
function nestedPattern(code: string): boolean {
  for (const match of code.matchAll(/\bexport\s+(?:const|let|var)\s*\{/g)) {
    let depth = 1;
    for (let at = (match.index ?? 0) + match[0].length; at < code.length && depth > 0; at += 1) {
      const char = code[at];
      if (char === '{' || char === '[' || code.startsWith('...', at)) return true;
      if (char === '}') depth -= 1;
    }
  }
  return false;
}

/** A module's code, comments and the formatter's choices aside: what two spellings share. */
const codeOf = (source: string): string => layoutFree(stripComments(source));

/**
 * The row a generated TEST may store in this slice, or `undefined`: its entity declares columns this
 * generator writes, and its `repo.ts`, when one is on disk, still exports `insert`. Named columns
 * (`x g entity invoice number:text`) must also stand under the rules written with them, since a
 * rule an author added can refuse a sample value. A slice an author reshaped has a row this
 * generator cannot spell, so its tests assert the branches that need none and leave the stored-row
 * case to the author.
 */
export function sliceRowShape(
  target: FeatureTarget,
  sliceEntity: string | undefined,
  sliceRepo: string | undefined,
): RowShape | undefined {
  if (sliceEntity === undefined) return undefined;
  if (sliceRepo !== undefined && !sliceExports(sliceRepo, 'insert')) return undefined;
  const shape = readRowShape(sliceEntity, names(target.feature).table);
  if (shape === undefined) return undefined;
  if (isDefaultColumns(shape.columns)) return { ...shape, columns: DEFAULT_COLUMNS };
  const written = entityFiles(target.feature, { ...target, ...shape }).find((file) =>
    file.path.endsWith('/entity.ts'),
  );
  return codeOf(sliceEntity) === codeOf(String(written?.contents)) ? shape : undefined;
}

/** Whether that row is the default one: what `backfill`, `export-rows` and `import-rows` move. */
export function sliceTakesScaffoldRow(
  target: FeatureTarget,
  sliceEntity: string | undefined,
  sliceRepo: string | undefined,
): boolean {
  const shape = sliceRowShape(target, sliceEntity, sliceRepo);
  return shape !== undefined && isDefaultColumns(shape.columns);
}

/**
 * The ONE permission `name` grants, when `source` declares it as a single literal call —
 * `export const canBlogWrite = can('blog:publish');` — or as the write rule `x g policy` /
 * `x g resource` write themselves (`ORG_WRITE_RULE`: the grant, then the input's org equals the
 * actor's), which a writer in the org passes. Anything else — another predicate, `and`/`or`, a
 * function, a re-export — is `undefined`: the grant cannot be read, and a generated test must not
 * assume one.
 */
export function grantOf(source: string, name: string): string | undefined {
  const code = stripComments(source);
  return grantPattern(name, 'literal').exec(code)?.[2] ?? grantPattern(name, 'org').exec(code)?.[2];
}

/**
 * Whether `name` is the generator's own org write rule (`ORG_WRITE_RULE`): then the contract's
 * exercise pins the input's org to the actor's, exactly as for a slice this run's policy writes.
 */
export function writesOrgRule(source: string, name: string): boolean {
  return grantPattern(name, 'org').test(stripComments(source));
}

/** A `;`, or the end of a line nothing continues: `can('a').and(…)` is another rule. */
const STATEMENT_END = '\\s*(?:;|(?=\\n\\s*(?:export|const|import|type|//|/\\*)|\\s*$))';

function grantPattern(name: string, form: 'literal' | 'org'): RegExp {
  const head = `\\bexport\\s+const\\s+${name}\\s*=\\s*can(?:<[A-Za-z0-9_]+>)?\\(\\s*(['"\`])([A-Za-z0-9_.*:-]+)\\1`;
  return form === 'literal'
    ? new RegExp(`${head}\\s*,?\\s*\\)${STATEMENT_END}`)
    : new RegExp(`${head}\\s*,\\s*${ORG_WRITE_RULE_PATTERN}\\s*,?\\s*\\)${STATEMENT_END}`);
}

/** `ORG_WRITE_RULE` with every run of whitespace free, so a formatter's line breaks still match. */
const ORG_WRITE_RULE_PATTERN = ORG_WRITE_RULE.split(/\s+/)
  .map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  .join('\\s*');
