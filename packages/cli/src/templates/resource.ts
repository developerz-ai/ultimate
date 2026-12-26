// `x g resource <name>` — the whole feature slice in one command: entity, repo, service, policy,
// two actions, a live list query, a form island and a route, each with a passing test. This is
// the blessed path; the individual generators exist for adding to a slice that already exists.

import { adminFiles } from './admin';
import { adminCatalogEntries, columnLabel } from './admin-catalog';
import { catalogJson } from './catalog-json';
import type { FeatureTarget } from './entity';
import { entityFiles } from './entity';
import { catalogPath, resolveLocales } from './locales';
import type { GeneratedFile, NameSet } from './naming';
import { names } from './naming';
import { policyFiles } from './policy';
import { queryFiles } from './query';
import { resourceArchiveFiles } from './resource-archive';
import { resourceCreateFiles } from './resource-create';
import { formIslandFiles } from './resource-form-island';
import { resourcePageFiles } from './resource-page';
import { resourceReindexFiles } from './resource-reindex';
import { serviceFiles } from './resource-service';
import { routeDir, routeFiles } from './route';
import type { RowShape } from './row-shape';
import { hasType, shapeOf } from './row-shape';
import { PLACEHOLDER_DB_MODULE } from './scaffold-db-client';
import { sliceFoundation } from './slice-foundation';

/** What the slice's form island wears; the page's own stylesheet is the route's. */
const uiStyle = (): string => `@use '@ultimat3/ui/tokens' as tokens;

.item {
  padding: tokens.space(2);
  border-radius: tokens.radius('sm');
  background: tokens.role('surface-raised');
  color: tokens.role('fg');
}
`;

// The admin's keys are always here, `--admin` or not: the entity is an admin screen the moment it
// joins the handle, and that screen reads `admin.<table>.title` and a label per column
// (`admin-catalog.ts`). A missing key renders ⟦key⟧ in the list's own header.
const catalogSource = (
  feature: NameSet,
  admin: Readonly<Record<string, string>>,
  shape: RowShape,
): string =>
  catalogJson({
    [`app.${feature.kebab}.empty`]: `No ${feature.pluralKebab} yet.`,
    ...Object.fromEntries(
      shape.columns.map(({ name }) => [`app.${feature.kebab}.${name}Label`, columnLabel(name)]),
    ),
    ...(hasType(shape, 'boolean')
      ? { [`app.${feature.kebab}.yes`]: 'Yes', [`app.${feature.kebab}.no`]: 'No' }
      : {}),
    [`app.${feature.kebab}.new`]: `New ${feature.kebab.replaceAll('-', ' ')}`,
    [`app.${feature.kebab}.submit`]: 'Save',
    [`app.${feature.kebab}.saved`]: 'Saved',
    // Shown for a refusal and for no answer at all, so it says what helps in either.
    [`app.${feature.kebab}.retry`]: 'Not saved. Check what you entered, then try again.',
    ...admin,
  });

export interface ResourceOptions extends FeatureTarget {
  /** `x g resource post --admin` — also emits the per-entity admin override. */
  readonly admin?: boolean;
  /** Every locale the feature's catalog ships for. Defaults to `['en']`. */
  readonly locales?: readonly string[];
  /**
   * The app's own catalog module — `@<app>/i18n`, read off `packages/i18n/package.json` by
   * `resolveCatalogModule`. Absent only for an app that ships no such package.
   */
  readonly catalogModule?: string;
  /**
   * The app has `apps/web/shared/shell.tsx`, the frame `x new` writes, for the page to sit in —
   * read off the disk by `x g`. Absent is no: a generation imports only what it writes or what the
   * caller said is there (`slice-foundation.test.ts`), and the page is then its own `<main>`.
   */
  readonly shell?: boolean;
}

export function resourceFiles(rawName: string, target: ResourceOptions): readonly GeneratedFile[] {
  const feature = names(rawName);
  // `dbModule` travels with the slice: every generator composed below may write the slice's
  // `repo.ts`, and one that lost the app's name would import the handle from a placeholder.
  const row = shapeOf({ ...target, archivable: true });
  const slice: FeatureTarget = {
    surfaceDir: target.surfaceDir,
    feature: feature.kebab,
    // The columns asked for, and the instant `archive-<feature>` stamps.
    ...row,
    ...(target.dbModule === undefined ? {} : { dbModule: target.dbModule }),
  };
  const dir = `${slice.surfaceDir}/${slice.feature}`;
  // The page this same call writes, from the function that decides where a route goes — the island
  // specifier is resolved against it, so re-deriving the path here would be two answers to one
  // question and only one of them reaches `routeFiles`.
  const dbModule = target.dbModule ?? PLACEHOLDER_DB_MODULE;
  const pageDir = routeDir('app', feature.pluralKebab);
  const locales = resolveLocales(target.locales);
  const entity = entityFiles(rawName, slice);
  // The entity this same call writes, handed to the generators composed below as if it were on
  // disk: they write into a slice that HAS data, so they read it rather than a neutral body.
  const written = (name: string): string =>
    String(entity.find((file) => file.path.endsWith(`/${name}.ts`))?.contents);
  const sliceEntity = written('entity');
  const sliceRepo = written('repo');
  return [
    ...entity,
    ...policyFiles(rawName, slice),
    // Not `x g action`'s body: a resource's create INSERTS (`resource-create.ts`).
    ...resourceCreateFiles(rawName, dir, dbModule, row),
    // Nor here: archiving stamps the row and takes it off the list (`resource-archive.ts`). Both
    // throw the slice's own not-found error, through the service.
    ...sliceFoundation(slice, ['errors']),
    ...resourceArchiveFiles(rawName, dir, dbModule, row),
    // And the read's test stores rows through that same repo, then reads them back in order.
    ...queryFiles(`${feature.camel}List`, { ...slice, live: true, sliceEntity, sliceRepo }),
    ...resourceReindexFiles(rawName, dir, dbModule, row),
    ...serviceFiles(feature, dir, dbModule, row),
    { path: `${dir}/ui.module.scss`, contents: uiStyle() },
    ...formIslandFiles(feature, dir, pageDir, row),
    ...locales.map((locale) => ({
      path: catalogPath(locale),
      contents: catalogSource(feature, adminCatalogEntries(rawName, slice), row),
      merge: 'json' as const,
    })),
    // Always an app route: a slice ships a live query, a form island and actions, and `generate()`
    // refuses `--surface site` for a resource. The stylesheet, the offline e2e test and the
    // title/description keys are `x g route`'s; the page and its unit test are the resource's
    // own (`resource-page.ts`) — they read the rows and mount the form, which a route cannot.
    ...routeFiles(feature.pluralKebab, {
      surface: 'app',
      locales,
      ...(target.catalogModule === undefined ? {} : { catalogModule: target.catalogModule }),
    }).filter((file) => !/\/page\.(tsx|test\.ts)$/.test(file.path)),
    ...resourcePageFiles({
      feature,
      dir,
      pageDir,
      shell: target.shell === true,
      dbModule,
      row,
      ...(target.catalogModule === undefined ? {} : { catalogModule: target.catalogModule }),
    }),
    ...(target.admin === true ? adminFiles(rawName, slice) : []),
  ];
}
