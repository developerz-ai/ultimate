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
  // Major 32 on main's runtime: the resource page's form island measures 67,733 B, past 66kb.
  ...[
    'apps/web/app/posts/page.tsx',
    'apps/web/app/posts/page.test.ts',
    'packages/cli/src/templates/resource-page.ts',
    'packages/cli/src/templates/shapes/offline.ts',
  ].map((template) => ({
    template,
    since: '32.0.0',
    none: "x new and x g resource now write a 70kb page budget (measured 67,733 B), was 66kb, and the offline shape's /posts 158kb (161,206 B), was 157kb; an existing app keeps its own budget, and one that lands over it gets X_BUDGET_EXCEEDED naming the measured bytes, so it raises its budget there with the reason, as every budget raise is the app's",
  })),
];
