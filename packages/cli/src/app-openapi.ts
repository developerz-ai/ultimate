// `openapi.json`, projected from the two registries: the actions by `@ultimat3/action`'s
// `buildOpenApi`, the queries by `@ultimat3/query`'s `queryOpenApiPaths`, merged and written.
//
// The CLI merges the two `paths` maps — those packages are one tier and cannot compose each other —
// writes the file and compares the bytes; it does not know how an operation is shaped, which is why
// there is no third OpenAPI builder to drift from the ones the packages serve. Until 2026-09 only
// the actions were here, and every `GET /_x/query/<name>` the server mounted was a route the spec
// had never heard of.

// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import type { OpenApiDocument } from '@ultimat3/action';
import {
  apiDeclaration,
  buildOpenApi,
  completeOpenApi,
  mountOpenApi,
  serializeOpenApi,
} from '@ultimat3/action';
import { errorDocsUrl, isJsonObject, renderCauseValue, UltimateError } from '@ultimat3/core';
import { bearerMount } from '@ultimat3/http';
import type { Manifest } from '@ultimat3/manifest';
import { queryOpenApiPaths } from '@ultimat3/query';
import { apiRoutes } from './api-routes';
import type { Finding } from './output';

export const OPENAPI_FILE = 'openapi.json';

/** One generated document: its app-root file and its exact bytes. */
export interface OpenApiArtifact {
  readonly file: string;
  readonly text: string;
}

/** Both registries in one document — the shape every app had before it declared `openapi`. */
function mergedDocument(manifest: Manifest): OpenApiDocument {
  const document = buildOpenApi({ title: manifest.app.name, version: manifest.app.version });
  // Disjoint by prefix (`/api/...`, `/_x/query/...`) until a pin puts both on one URL, so the
  // merge is per method. `serializeOpenApi` sorts the merged keys.
  return { ...document, paths: mergeOpenApiPaths(document.paths, queryOpenApiPaths()) };
}

/** The operation keys of a path item: anything else (`parameters`, `summary`) is shared. */
const METHODS: ReadonlySet<string> = new Set([
  'get',
  'put',
  'post',
  'delete',
  'patch',
  'options',
  'head',
  'trace',
]);

/** One method declared by both an action and a query on one OpenAPI path. */
export class OpenApiMethodClashError extends UltimateError {
  constructor(input: { readonly path: string; readonly method: string }) {
    super({
      code: 'X_OPENAPI_METHOD_CLASH',
      cause: `an action and a query both declare ${input.method.toUpperCase()} ${renderCauseValue(input.path)}, so openapi.json could describe only one of them`,
      fix: `query({ http: { path: '/orders/:id/summary' } })   // pin the read off ${input.path}, or give the action another method: action({ http: { path, method: 'PUT' } })`,
      meta: { path: input.path, method: input.method },
    });
  }
}

/**
 * Two OpenAPI paths that differ only in a parameter's name: one template to OpenAPI ("templated
 * paths with the same hierarchy but different templated names MUST NOT exist"), two keys to the
 * map. Merged as they stand, the spec is invalid and a generated client keeps one of them (#1786).
 * The same code as a method both claim: either way two projections answer on one OpenAPI path.
 */
export class OpenApiTemplateClashError extends UltimateError {
  constructor(input: {
    readonly paths: readonly [string, string];
    /** A method both paths answer: one pin would then be the method clash, so one moves off. */
    readonly shared?: string | undefined;
  }) {
    const [first, second] = input.paths;
    const pin = first.replace(/\{([^}/]*)\}/g, ':$1');
    const literal = (path: string): string => renderCauseValue(path).replaceAll('"', "'");
    const both = `${renderCauseValue(first)} or ${renderCauseValue(second)}`;
    super({
      code: 'X_OPENAPI_METHOD_CLASH',
      cause: `${renderCauseValue(first)} and ${renderCauseValue(second)} differ only in a parameter's name, so OpenAPI reads them as one path template and openapi.json cannot hold both`,
      fix:
        input.shared === undefined
          ? `query({ http: { path: ${literal(pin)} } })   // one parameter name for one template: every action and query pinned at ${both} spells it the same, action({ http: { path, method } }) included`
          : `query({ http: { path: ${literal(`${pin}/summary`)} } })   // ${both} both answer ${input.shared.toUpperCase()}, so one pin would clash on the method: move one of them off the template, or give the action another method: action({ http: { path, method: 'PUT' } })`,
      meta: { paths: [first, second] },
    });
  }
}

/** A path as OpenAPI compares it: every `{name}` the same placeholder. */
const templateOf = (path: string): string => path.replace(/\{[^}/]*\}/g, '{}');

/** Refuses two keys of one template (`OpenApiTemplateClashError`), in key order so it is stable. */
function refuseTemplateClash(paths: Readonly<Record<string, unknown>>): void {
  const seen = new Map<string, string>();
  for (const path of Object.keys(paths).sort()) {
    const template = templateOf(path);
    const held = seen.get(template);
    if (held !== undefined) {
      const methods = (key: string): string[] => {
        const item = paths[key];
        return isJsonObject(item) ? Object.keys(item).filter((name) => METHODS.has(name)) : [];
      };
      const shared = methods(held).find((method) => methods(path).includes(method));
      throw new OpenApiTemplateClashError({ paths: [held, path], shared });
    }
    seen.set(template, path);
  }
}

/**
 * The two `paths` maps merged PER METHOD. A pinned read (`query({ http: { path: '/orders/:id' } })`)
 * and pinned actions (`PUT`/`DELETE` on the same template) share one path item; a spread per path
 * key kept the query's item whole and dropped the actions' operations from the spec and the typed
 * client. A method both claim is refused (`X_OPENAPI_METHOD_CLASH`), never silently replaced; so
 * are two keys of one template, which no spec can hold apart.
 */
export function mergeOpenApiPaths(
  actions: Readonly<Record<string, unknown>>,
  queries: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...actions };
  for (const [path, item] of Object.entries(queries)) {
    const held = Object.hasOwn(merged, path) ? merged[path] : undefined;
    if (!isJsonObject(held) || !isJsonObject(item)) {
      merged[path] = item;
      continue;
    }
    const method = Object.keys(item).find((key) => METHODS.has(key) && Object.hasOwn(held, key));
    if (method !== undefined) throw new OpenApiMethodClashError({ path, method });
    merged[path] = { ...held, ...item };
  }
  refuseTemplateClash(merged);
  return merged;
}

/**
 * The exact bytes on disk — deterministic, so `x verify` can compare them literally. An app that
 * declared `defineApi({ openapi })` gets the COMPLETE document (its info and servers, security
 * schemes, 401/429 on authenticated operations); one that did not keeps the bytes it had.
 */
export const openApiJson = (manifest: Manifest): string => {
  const merged = mergedDocument(manifest);
  const declared = apiDeclaration();
  if (declared.openapi === undefined) return serializeOpenApi(merged);
  return serializeOpenApi(
    completeOpenApi(merged, {
      declared: declared.openapi,
      routes: apiRoutes(),
      bearer: (declared.http?.mounts ?? []).length > 0,
    }),
  );
};

/**
 * Every document the app maintains: `openapi.json`, then one per bearer mount that names a file
 * (`mounts: [{ prefix: '/v1', openapi: 'openapi.v1.json', … }]`) — only the cut, at the mounted
 * paths. The mount is built once here as the boot builds it, so a scope naming a primitive nothing
 * registered is refused by `x manifest` as it would be by the server (`X_BEARER_MOUNT_INVALID`).
 */
export const openApiArtifacts = (manifest: Manifest): readonly OpenApiArtifact[] => {
  const declared = apiDeclaration();
  const mounts = (declared.http?.mounts ?? []).filter((mount) => mount.openapi !== undefined);
  const artifacts: OpenApiArtifact[] = [{ file: OPENAPI_FILE, text: openApiJson(manifest) }];
  if (mounts.length === 0) return artifacts;
  const merged = mergedDocument(manifest);
  const routes = apiRoutes();
  for (const mount of mounts) {
    bearerMount({
      prefix: mount.prefix,
      routes,
      scopes: mount.scopes,
      resolveToken: () => null,
      ...(mount.tenant === undefined ? {} : { tenant: mount.tenant }),
    });
    artifacts.push({
      file: mount.openapi ?? OPENAPI_FILE,
      text: serializeOpenApi(
        mountOpenApi(merged, { declared: declared.openapi ?? {}, mount, routes }),
      ),
    });
  }
  return artifacts;
};

/**
 * The typed client is generated from `openapi.json`, so a stale spec ships a wrong client. One
 * check, read by `x verify`'s `manifest` step AND `x manifest --check` — which looked at
 * `x.manifest.json` alone and answered "fresh" over a spec the gate refused. A mount's document
 * is checked the same way, and — because the app ASKED for it by naming the file — is stale when
 * it is missing, where an absent `openapi.json` is an app that does not maintain one.
 */
export async function openApiStaleness(
  root: string,
  manifest: Manifest,
): Promise<readonly Finding[]> {
  const findings: Finding[] = [];
  // Nothing to compare: an app that keeps no openapi.json and names no mount document never asked
  // for one, so it is never built here — building it refuses a template clash (#1811) it never had.
  const mounted = (apiDeclaration().http?.mounts ?? []).some(
    (mount) => mount.openapi !== undefined,
  );
  if (!mounted && !(await Bun.file(join(root, OPENAPI_FILE)).exists())) return findings;
  for (const artifact of openApiArtifacts(manifest)) {
    const path = join(root, artifact.file);
    const exists = await Bun.file(path).exists();
    if (!exists && artifact.file === OPENAPI_FILE) continue;
    if (exists && (await Bun.file(path).text()) === artifact.text) continue;
    findings.push({
      code: 'X_MANIFEST_STALE',
      cause: exists
        ? `${artifact.file} does not match the actions the code registers`
        : `${artifact.file} is declared by a bearer mount and has not been written`,
      fix: 'x manifest',
      docs: errorDocsUrl('X_MANIFEST_STALE'),
      at: artifact.file,
    });
  }
  return findings;
}
