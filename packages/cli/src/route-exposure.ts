// What `contract-diff` says of a page that opened: its gate gone, loosened or another one, or one
// visitor's page a shared cache may now keep. Said and not failed on `main`. One finding per old → new rule, at
// the file the pages share, because one edit to a shared function opens every page it builds; and
// one line per page, for `--json`.

import { errorDocsUrl } from '@ultimat3/core';
import type { ManifestChange, PageExposure } from '@ultimat3/manifest';
import { MANIFEST_FILENAME } from '@ultimat3/manifest';
import type { RouteDescriptor } from '@ultimat3/render';
import { describePages } from '@ultimat3/render';
import type { Finding } from './output';
import type { RouteFrom } from './route-facts';
import { fileOf, filesOf, routeOrigins } from './route-facts';

const CODE = 'X_ROUTE_EXPOSED';

/** How many pages a finding names before it counts the rest. */
const PAGES_SHOWN = 3;

/** One opened page, and where its config is built. */
interface OpenedPage {
  readonly exposure: PageExposure;
  /** The page file, then every other place that wrote part of its config. None when mounted. */
  readonly files: readonly string[];
  /** `defineAdmin`, for a page whose gate and cache no app file writes. */
  readonly mountedBy?: string;
}

export interface ExposureReport {
  readonly findings: readonly Finding[];
  readonly warnings: readonly string[];
}

/** `exposed` is `ManifestDiff.exposed`. Call after `loadApp`: the files are the route table's. */
export async function exposureReport(
  root: string,
  exposed: readonly ManifestChange[] = [],
): Promise<ExposureReport> {
  if (exposed.length === 0) return { findings: [], warnings: [] };
  const routes = new Map(describePages().map((route) => [route.path, route]));
  const origins = await routeOrigins(root);
  const pages = exposed.flatMap(({ exposes }) =>
    exposes === undefined
      ? []
      : [openedPage(exposes, routes.get(exposes.url), origins.get(exposes.url))],
  );
  const groups = new Map<string, OpenedPage[]>();
  for (const page of pages) {
    const { fact, was, now } = page.exposure;
    const key = JSON.stringify([fact, was, now, page.mountedBy ?? null]);
    groups.set(key, [...(groups.get(key) ?? []), page]);
  }
  return {
    findings: [...groups.values()].map(findingOf),
    warnings: pages.map((page) => {
      const { cause, fix } = findingOf([page]);
      return `${CODE} ${cause} — fix: ${fix}`;
    }),
  };
}

function openedPage(
  exposure: PageExposure,
  route: RouteDescriptor | undefined,
  from: RouteFrom = {},
): OpenedPage {
  if (route === undefined) return { exposure, files: [] };
  const { mount } = route;
  // A claimed one too: the config its file exports is the one the mounter issued for it.
  return mount === undefined
    ? { exposure, files: [route.file, ...filesOf(from, route.file)] }
    : { exposure, files: [], mountedBy: mount.by };
}

function findingOf(pages: readonly OpenedPage[]): Finding {
  const [first] = pages as readonly [OpenedPage, ...OpenedPage[]];
  const places = placesOf(pages);
  const at = places.map(fileOf).find((file) => file !== undefined) ?? first.files[0];
  return {
    code: CODE,
    cause: causeOf(first.exposure, namedPages(pages)),
    fix: `${restoreOf(first, places)} Only if the change is meant: x manifest, then commit ${MANIFEST_FILENAME}`,
    docs: errorDocsUrl(CODE),
    ...(at === undefined ? {} : { at }),
  };
}

/** Where the lost rule can have been: a file every page shares, and a lone page's own. */
function placesOf(pages: readonly OpenedPage[]): readonly string[] {
  const [first, ...others] = pages;
  if (first === undefined || others.length === 0) return first?.files ?? [];
  return first.files.filter((file) => others.every((page) => page.files.includes(file)));
}

function namedPages(pages: readonly OpenedPage[]): string {
  const named = pages.slice(0, PAGES_SHOWN).map(({ exposure, files, mountedBy }) => {
    const where = mountedBy === undefined ? files.join(' + ') : `${mountedBy}()`;
    return where === '' ? exposure.url : `${exposure.url} (${where})`;
  });
  const more = pages.length - named.length;
  const rest = more === 0 ? '' : ` and ${more} more page${more === 1 ? '' : 's'}`;
  return `${named.join(', ')}${rest}${more === 0 ? '' : ' (--json lists every one)'}`;
}

const ruleOf = (permissions: readonly string[]): string =>
  permissions.length === 0 ? 'public' : permissions.join(' + ');

/** What moved, by its key: a cache also opens when the page it holds is rendered per request now. */
const movedKey = ({ fact, was }: PageExposure): 'permissions' | 'cache' | 'render' =>
  fact === 'cache' && (was[0] === 'static' || was[0] === 'isr') ? 'render' : fact;

function causeOf(exposure: PageExposure, pages: string): string {
  const { fact, was, now } = exposure;
  if (fact === 'cache') {
    const key = movedKey(exposure);
    const kept = key === 'render' ? ', cache shared' : '';
    return `${key} ${was.join()} -> ${now.join()}${kept}: a CDN may keep one visitor's page and answer others with it, on ${pages}`;
  }
  const move = `${ruleOf(was)} -> ${ruleOf(now)}`;
  if (now.length === 0) return `gate removed, ${move}: everyone is served ${pages}`;
  const lost = was.filter((permission) => !now.includes(permission)).join(' + ');
  const gained = now.filter((permission) => !was.includes(permission)).join(' + ');
  return gained === ''
    ? `gate loosened, ${move}: visitors without ${lost} are served ${pages}`
    : `permission changed, ${move}: visitors with ${gained} and without ${lost} are served ${pages}`;
}

/** Opens with the rule to paste back: the version or the manifest is the last thing to edit. */
function restoreOf({ exposure, mountedBy }: OpenedPage, places: readonly string[]): string {
  const { was } = exposure;
  const key = movedKey(exposure);
  if (mountedBy !== undefined) {
    const listed = was.map((value) => `'${value}'`).join(', ');
    return `x routes --json   # ${mountedBy}() mounts it: put back the ${key} ${listed}.`;
  }
  const where =
    places.length === 0 ? "each page's file (x routes --json names it)" : places.join(' or ');
  if (key === 'render') {
    return `cache: 'no-store'   // add it in ${where}, or put render: '${was[0] ?? ''}' back.`;
  }
  const rule =
    key === 'permissions'
      ? `policy: { permission: '${was[0] ?? ''}' }`
      : was[0] === 'private'
        ? "cache: { mode: 'private' }"
        : "cache: 'no-store'";
  return `${rule}   // put it back in ${where}.`;
}
