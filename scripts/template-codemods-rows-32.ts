// Major 32's template rows: Solid 2 (CHANGELOG entry 27) — the pins and jsxImportSource, the
// renderer's imports and the two functions ui's runtime seam gained, each its own codemod — and the
// budgets the scaffold raised; then 32.1.0's (plan 101 sweep 1). Apart from
// `template-codemods-rows.ts`, under the file-size ceiling.

import type { TemplateCodemodRow } from './template-codemods-rows';

export const TEMPLATE_CODEMOD_ROWS_32: readonly TemplateCodemodRow[] = [
  ...['AGENTS.md', 'CLAUDE.md', 'packages/cli/src/templates/scaffold-docs.ts', 'x.verify.json'].map(
    (template) => ({ template, since: '32.1.1', codemod: 'agents-md-budget-merged' }),
  ),
  {
    template: 'packages/cli/src/templates/scaffold-guards.ts',
    since: '32.1.1',
    none: 'the built-in legacy JSX guard runs from the installed CLI; existing apps do not need a generated guard file rewritten',
  },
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
  // 32.1.0, plan 101 sweep 1: six guards promoted into the framework, named in the brief.
  ...['AGENTS.md', 'CLAUDE.md', 'packages/cli/src/templates/scaffold-docs.ts'].map((template) => ({
    template,
    since: '32.1.0',
    codemod: 'docs-shipped-guards-promoted',
  })),
  // The brief's budget rises with those rows, and `roadmap` is never excused: it never applies.
  ...['x.verify.json', 'packages/cli/src/templates/scaffold-verify-floor.ts'].flatMap((template) =>
    ['agents-md-budget-promoted', 'verify-floor-roadmap'].map((codemod) => ({
      template,
      since: '32.1.0',
      codemod,
    })),
  ),
  // `@types/bun` pinned exactly in `x new` (`BUN_TYPES_VERSION`) after 1.5.0 reached every scaffold.
  ...['package.json', 'packages/cli/src/templates/scaffold-repo.ts'].map((template) => ({
    template,
    since: '32.1.0',
    none: "an existing app's ^1.4.0 is harmless: every @ultimat3/* source an app typechecks was fixed in the same release to compile under @types/bun 1.4.x AND 1.5.0 (the Bun plugin callbacks name OnLoadArgs/OnResolveArgs, a killed icacls run's exitCode is null), so the pin is x new's choice of a tested version, not a repair an app needs",
  })),
  {
    template: 'packages/cli/src/templates/scaffold-guards.ts',
    since: '32.1.0',
    none: "x new writes the same guards/shipped.json: the six promoted guards run from the installed CLI (guards-built-in.ts), report-only, so an existing app has them on its next x verify with no file of its own to move; an app's own fork of one is guard-fork-converge's",
  },
  {
    template: 'apps/web/runtime.ts',
    since: '32.1.0',
    none: "a comment beside the commented-out purge override now says a CDN token alone resolves to no purge and X_CACHE_PURGE_PARTIAL; the default is chosen in @ultimat3/cache, never in this file, so an existing runtime.ts gets the new behaviour unedited and x upgrade leaves the app's prose alone",
  },
  ...['packages/cli/src/templates/job.ts', 'packages/cli/src/templates/job-queue.ts'].map(
    (template) => ({
      template,
      since: '32.1.0',
      none: "x g job and x g task now write queue: when the app's worker serves no default queue; an existing job is the app's code, and one enqueued on a queue no worker of the build serves is already refused by x deploy verify (X_DEPLOY_QUEUE_UNSERVED) and named at worker boot (runtime-jobs-unserved.ts), so x upgrade leaves it alone",
    }),
  ),
  {
    template: 'packages/cli/src/templates/sign-in-oidc.ts',
    since: '32.1.0',
    none: "x g sign-in --oidc now writes wiring over oidcLogin, with an in-process development issuer; an existing app's oidc.ts and sign-in-routes.ts are its own code over oauthLogin, discoverOAuthProvider and registerOAuthProvider, which @ultimat3/auth still exports unchanged, so they keep signing in and x upgrade leaves them alone",
  },
];
