/**
 * What `recipes:` and `extraRecipes:` add to a `defineAppMcp` server, after the boot checks: the
 * `docs` tool, one `docs://<section>/<name>` resource per recipe, and — for a caller's own — a
 * per-caller resource source. Nothing at all without either option.
 */

import { McpToolDuplicateError } from './errors';
import type { McpSplitOptions } from './meta-split-options';
import type { McpResourceGroups, McpSurfaceOption } from './meta-surface';
import { MetaSurface } from './meta-surface';
import { noteServedRecipes } from './recipe-links';
import { RecipeTarget } from './recipe-target';
import type { McpRecipe } from './recipes';
import {
  assertNoRecipeResources,
  checkRecipes,
  DEFAULT_SECTION,
  recipeResources,
  sectionOf,
} from './recipes';
import type { DocsToolOptions, ExtraRecipes } from './recipes-tool';
import { DOCS_TOOL, recipesFor, recipesTool } from './recipes-tool';
import type { AnyMcpTool } from './registry';
import type { McpResource, McpResourceSource } from './resources';
import type { McpTenant } from './tenant';
import { listTenantsTool } from './tenant';

export interface RecipeSurface {
  readonly tools: readonly AnyMcpTool[];
  readonly resources: readonly McpResource[];
  readonly resourceSources: readonly McpResourceSource[];
}

/** The surface the server will serve, as the app declared it: what a recipe step is checked against. */
export interface ServedSurface {
  readonly surface?: McpSurfaceOption | undefined;
  readonly groups?: McpResourceGroups | undefined;
  readonly split?: McpSplitOptions | undefined;
  readonly tenant?: McpTenant | undefined;
  /** The app's per-caller `catalog:` is set: resources may exist that the boot does not hold. */
  readonly dynamic?: boolean;
}

export function withRecipes(
  tools: readonly AnyMcpTool[],
  resources: readonly McpResource[],
  recipes: readonly McpRecipe[] | undefined,
  extra: ExtraRecipes | undefined,
  options: DocsToolOptions = {},
  served: ServedSurface = {},
): RecipeSurface {
  const declared = recipes ?? [];
  if (declared.length === 0 && extra === undefined) {
    return { tools, resources, resourceSources: [] };
  }
  assertNoRecipeResources(resources, declared);
  // The one name this adds; an app tool already called `docs` is a duplicate, never a shadow.
  if (tools.some((tool) => tool.name === DOCS_TOOL)) {
    throw new McpToolDuplicateError({ name: DOCS_TOOL, declaredBy: ['tools:', 'recipes:'] });
  }
  const final: readonly AnyMcpTool[] = [
    ...tools,
    recipesTool(declared, () => target, extra, options),
  ];
  const target = targetOf(final, served);
  checkRecipes(declared, target);
  // Error links name `docs://recipes/<name>` only: the other sections are not theirs to judge.
  noteServedRecipes(
    declared.filter((recipe) => sectionOf(recipe) === DEFAULT_SECTION).map((recipe) => recipe.name),
  );
  const source: McpResourceSource | undefined =
    extra === undefined
      ? undefined
      : {
          list: async (caller) =>
            recipeResources(
              (await recipesFor([], extra, target, caller)).map((entry) => entry.recipe),
              target,
            ),
        };
  return {
    tools: final,
    resources: [...resources, ...recipeResources(declared, target)],
    resourceSources: source === undefined ? [] : [source],
  };
}

/**
 * What a step may name: the final catalog with `docs`, `list_tenants` when the server registers it,
 * and the doors of the meta surface it serves — built as `mcpServer` builds it, so a surface that
 * boot refuses is refused here first, with the same error.
 */
function targetOf(final: readonly AnyMcpTool[], served: ServedSurface): RecipeTarget {
  const tenant = served.tenant;
  const lister =
    tenant === undefined || tenant.discover !== undefined ? [] : [listTenantsTool(tenant)];
  const meta = MetaSurface.build({
    surface: served.surface,
    groups: served.groups,
    tools: final,
    split: served.split,
  });
  return new RecipeTarget({
    tools: [...final, ...lister],
    meta,
    tenantArg: tenant?.arg,
    dynamic: served.dynamic === true,
  });
}
