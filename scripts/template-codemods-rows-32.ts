// Major 32's template rows: Solid 2 (CHANGELOG entry 27) — the pins and jsxImportSource, the
// renderer's imports and the two functions ui's runtime seam gained, each its own codemod — and the
// budgets the scaffold raised. Apart from `template-codemods-rows.ts`, under the file-size ceiling.

import type { TemplateCodemodRow } from './template-codemods-rows';

export const TEMPLATE_CODEMOD_ROWS_32: readonly TemplateCodemodRow[] = [
  ...['package.json', 'tsconfig.json', 'packages/cli/src/templates/scaffold-repo.ts'].map(
    (template) => ({ template, since: '32.0.0', codemod: 'solid-2-pins' }),
  ),
  ...[
    'apps/web/app/dashboard/dashboard-motion.island.tsx',
    'apps/web/app/post/post-form.island.tsx',
    'apps/web/shared/theme-toggle.island.tsx',
    'packages/cli/src/templates/island.ts',
    'packages/cli/src/templates/resource-form-island.ts',
    'packages/cli/src/templates/scaffold-shell.ts',
    'packages/cli/src/templates/shapes/dashboard-motion.ts',
    'packages/cli/src/templates/shapes/offline-form.ts',
  ].map((template) => ({ template, since: '32.0.0', codemod: 'solid-2-runtime-owner' })),
  ...[
    'apps/web/app/post/ui.tsx',
    'apps/web/app/posts/[id]/page.tsx',
    'apps/web/shared/shell.tsx',
    'apps/web/shared/site-frame.tsx',
    'apps/web/site/[page]/page.tsx',
    'apps/web/site/page.tsx',
    'apps/web/site/posts/[slug]/page.tsx',
    'packages/cli/src/templates/scaffold-ui-package.ts',
    'packages/cli/src/templates/shapes/blog-site.ts',
    'packages/cli/src/templates/shapes/content-site.ts',
    'packages/cli/src/templates/shapes/dashboard-detail.ts',
    'packages/ui/src/card.tsx',
  ].map((template) => ({ template, since: '32.0.0', codemod: 'solid-2-imports' })),
  {
    template: 'packages/cli/src/templates/resource.ts',
    since: '32.0.0',
    none: "a comment in the generated list page now names <For keyed={false}> where it named Solid 1's <Index>; an existing page's comment is the app's prose and its code is untouched, so x upgrade leaves it alone",
  },
  // Major 32: the resource page's form island measures 90,797 B under Solid 2, past 66kb; the
  // scaffold's own budget blocks rise with it (`solid-2-budgets`).
  ...[
    'apps/web/app/posts/page.tsx',
    'apps/web/app/posts/page.test.ts',
    'packages/cli/src/templates/resource-page.ts',
    'packages/cli/src/templates/shapes/offline.ts',
  ].map((template) => ({ template, since: '32.0.0', codemod: 'solid-2-budgets' })),
  ...[
    'apps/web/app/posts/offline-write.e2e.test.ts',
    'packages/cli/src/templates/shapes/offline-e2e.ts',
  ].map((template) => ({ template, since: '32.0.0', codemod: 'solid-2-offline-e2e' })),
  // The new guard runs built in from this release; x new writes its error row into
  // guards/shipped.json, and an existing app has no vendored copy to migrate.
  {
    template: 'packages/cli/src/templates/scaffold-guards.ts',
    since: '32.0.2',
    none: 'a brand-new shipped guard runs built in on install; an existing app holds no vendored copy of it to migrate, so there is nothing x upgrade can rewrite',
  },
  ...['AGENTS.md', 'CLAUDE.md', 'packages/cli/src/templates/scaffold-docs.ts'].map((template) => ({
    template,
    since: '32.0.2',
    none: 'the new guard is a documentation row in scaffolded AGENTS.md, CLAUDE.md and the docs template; an app keeps its own copy of these notes, but a newly documented rule needs no file rewrite',
  })),
  // The legacy-jsx-attribute guard makes x new put `job` in steps rather than in skip in the
  // scaffolded floor; an app keeps the floor it already has, and its own gate still runs job.
  {
    template: 'x.verify.json',
    since: '32.0.2',
    none: "the change moves `job` from the scaffolded floor's skip list into its steps; an existing app keeps the floor x new wrote for it, and its own job step keeps running where it already does, so x upgrade leaves the file alone",
  },
  // #1722: the dev stack names its Compose project; unnamed, every app's was `docker`.
  ...['docker/docker-compose.dev.yml', 'packages/cli/src/templates/scaffold-docs.ts'].map(
    (template) => ({ template, since: '32.0.1', codemod: 'compose-dev-name' }),
  ),
];
