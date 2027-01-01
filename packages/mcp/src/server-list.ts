// Single responsibility: what `tools/list` shows one caller of one catalog view: the flat tools, or
// the meta tools with what the app left ungrouped, each with the tenant argument published.

import type { MetaSurface } from './meta-surface';
import type { McpCaller, ToolListEntry } from './registry';
import type { CatalogView } from './server-catalog';
import type { McpTenant } from './tenant';
import { withTenantArg } from './tenant';

/** `meta` when this caller is served it, else `undefined` — one rule for the boot and a resolved view. */
export function metaServed(
  meta: MetaSurface | undefined,
  caller: McpCaller,
): MetaSurface | undefined {
  return meta !== undefined && meta.surfaceFor(caller) !== 'flat' ? meta : undefined;
}

export function listedTools(
  view: CatalogView,
  tenant: McpTenant | undefined,
  caller: McpCaller,
): readonly ToolListEntry[] {
  const flat = view.tools.list(caller);
  const meta = metaServed(view.meta, caller);
  const withArg = (entries: readonly ToolListEntry[]) =>
    tenant === undefined ? entries : withTenantArg(entries, tenant);
  if (meta === undefined) return withArg(flat);
  // Constant: the meta tools plus whatever the app left ungrouped (`docs`, `whoami`).
  const entries = meta.entries(meta.surfaceFor(caller) === 'meta' ? 'meta' : 'meta-split');
  return withArg(
    [...flat.filter((tool) => !meta.isGrouped(tool.name)), ...entries].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    ),
  );
}
