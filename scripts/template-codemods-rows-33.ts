// The 33.x rows of `template-codemods-rows.ts`, split out at the file ceiling: the answer for
// each scaffold-owned template a 33.x release changes. Same shape, same rule: a codemod, or why
// no app needs one.

import type { TemplateCodemodRow } from './template-codemods-rows';

/** A new shipped guard x new gates from the start; every older app runs it report-only. */
const LEGACY_JSX_ATTRIBUTE_WHY =
  'x new now writes an "error" row for the new legacy-jsx-attribute guard into guards/shipped.json; the guard runs built in from the installed CLI in every app, report-only where no row gates it, so an existing app gets it on install, and gating it is that app\'s decision (an "error" row in its own guards/shipped.json), which x upgrade leaves alone';

/** The brief's row naming it, and the byte budget that row costs a new app's x.verify.json. */
const LEGACY_JSX_ATTRIBUTE_ROW_WHY =
  "x new's brief gains a conventions row naming the legacy-jsx-attribute guard, and its x.verify.json the agentsMdMaxBytes that row costs; an existing app's brief is its own text and its budget its own number, the guard reports without the row, and adding one is the app's edit, so x upgrade leaves both alone";

/** The chart's identity labels as strings the API server takes, in every object that writes one. */
const CHART_LABELS_WHY =
  "the chart's name, instance and version labels are quoted and the version cut to 63 characters: only a release named like a number or a boolean, or an image tag past 63 characters, renders differently, and both were refused by the API server before; an existing chart renders the objects it did, so x upgrade leaves it alone";

/** The migrate Job's fence: a new object, and the prose and values comment that now name it. */
const CHART_MIGRATE_FENCE_WHY =
  "a new chart fences the migrate Job with a NetworkPolicy of its own (templates/migrate-networkpolicy.yaml, a hook ahead of the Job; the values and networkpolicy.yaml comments name it); an existing chart's Job migrates as it did, unfenced, and which policies a cluster gets is the app's decision — copying that one file out of a fresh scaffold adds it — so x upgrade leaves the chart alone";

/** The splice reads the author's file by its syntax; what it writes is what it wrote. */
const RUNTIME_SPLICE_WHY =
  "x g sign-in finds its place in an apps/web/runtime.ts of any style (quotes, semicolons, indentation) and still knows x new's own test there; what it writes over the untouched scaffold is byte-identical, and the reader ships in the CLI, so x upgrade has no file to change";

/** One property access, spelled as the scaffold's own linter asks. */
const HOOK_SPELLING_WHY =
  "the format hook reads process.env.CLAUDE_PROJECT_DIR with a dot, as Biome's useLiteralKeys hints in a fresh app; the hook an app has reads the same variable the same way and a hint fails no lint, so x upgrade leaves it alone";

const CLI_TEMPLATES = 'packages/cli/src/templates';
const POST = 'apps/web/app/post';

/** The example slice and `x g resource`: archiving archives, over a new column. */
const ARCHIVE_WHY =
  "x new's example slice and x g resource now archive: a nullable archivedAt column, a list and a live query that leave archived rows out, and an archive action that stamps the row instead of only answering it; an existing slice is the app's own code over its own table, so the change needs a migration and decides which rows its list hides — until the app writes it, its generated archive action still answers the row and archives nothing — so x upgrade leaves it alone";

/** `reindexX` had a placeholder body; it now drops the slice's cached reads. */
const REINDEX_WHY =
  "the generated reindex job now drops the slice's cached reads, where its body was a placeholder that listed one row; an existing app's job is its own code, runs as it did, and what it should refresh is the app's to say, so x upgrade leaves it alone";

/** What `x g` writes from the next run on. */
const GENERATOR_WHY =
  "what x g writes from the next run on: the columns named on the command line reach the entity, its form, its reads and its tests, and with none named a slice is the default pair as before; files an earlier run wrote are the app's own code and keep working, so x upgrade leaves them alone";

/** A job, action or mutator body nobody wrote says so. */
const UNWRITTEN_WHY =
  "x g job, x g action and x g mutator write a body that refuses by name until its author writes it, off in apps/web/exercise.ts with that reason, where each passed doing nothing; what an earlier run wrote is the app's own code, and turning one that answers into one that throws would break a running queue or a client, so x upgrade leaves it alone";

/** Comments and names in the example slice, no behaviour. */
const FORM_WORDING_WHY =
  "the example form names each signal after its column and two comments follow; the page renders and sends what it did, and an existing app's form is its own code, so x upgrade leaves it alone";

const BUDGET_TEST_WHY =
  "a generated page test now asserts that a budget is declared, not its number, so a raise is one edit; an existing app's test states the number its own page.tsx holds and passes until one of the two moves, and it is the app's file, so x upgrade leaves it alone";

const BUDGET_PARAMS_WHY =
  "a generated [param] page now names budget.params, the id the build weighs it at; an existing page's budget is compared with nothing, as before, and which id stands for the page is the app's to say, so x upgrade leaves it alone";

const HOVER_WHY =
  "the site page's button states its text colour on hover beside the background; the button's own rule already sets that colour in every state, so an existing page looks the same without the line, and x upgrade leaves it alone";

const FLOATING_PROMISES_WHY =
  "a new app's Biome config turns on nursery/noFloatingPromises; in an existing app the rule could turn a green lint red on code that works, and which lint rules gate it is that app's decision, so x upgrade leaves its biome.json alone";

const REGISTRY_WHY =
  "a new image workflow takes another registry from repository variables, and the README names them; an existing workflow pushes to ghcr.io with the job's own token exactly as this one does with none set, and one already pointed elsewhere is the app's own, so x upgrade leaves both files alone";

/** Beside the codemods that carry ci.yml's corrections: the part that is a saving, not a fix. */
const CI_SCOPE_WHY =
  'a new ci.yml also gates a tree a green run already proved once, and a Markdown-only push by the steps that read it; an existing workflow runs the whole gate on every push, which is slower and never wrong, and its jobs may be renamed, added to or required by a branch rule, so x upgrade adds no job to it';

/** A shipped guard new apps gate from the start, with the brief's row and the bytes it costs. */
const UNAWAITED_ENQUEUE_WHY =
  'x new now writes an "error" row for the new unawaited-enqueue guard into guards/shipped.json, a conventions row naming it into the brief and the agentsMdMaxBytes that row costs into x.verify.json; the guard runs built in from the installed CLI in every app, report-only where no row gates it, and gating it is that app\'s decision, so x upgrade leaves all four files alone';

export const TEMPLATE_CODEMOD_ROWS_33: readonly TemplateCodemodRow[] = [
  ...['guards/shipped.json', 'packages/cli/src/templates/scaffold-guards.ts'].map((template) => ({
    template,
    since: '33.1.0',
    none: LEGACY_JSX_ATTRIBUTE_WHY,
  })),
  ...['AGENTS.md', 'CLAUDE.md', 'x.verify.json', 'packages/cli/src/templates/scaffold-docs.ts'].map(
    (template) => ({ template, since: '33.1.0', none: LEGACY_JSX_ATTRIBUTE_ROW_WHY }),
  ),
  {
    template: 'packages/cli/src/templates/sign-in-oidc.ts',
    since: '33.1.0',
    none: 'the generated routes mount `devIdp.authorize` directly with `{ ip: request.ctx.ip }` and no longer write `this-machine.ts`; the package refuses a LAN caller itself. An existing app keeps its `this-machine.ts` and its wrapped mount, which work as before, so x upgrade leaves them alone.',
  },
  ...[
    'docker/helm/templates/_helpers.tpl',
    'docker/helm/templates/deployments.yaml',
    'docker/helm/templates/service.yaml',
    'docker/helm/templates/servicemonitor.yaml',
    'packages/cli/src/templates/scaffold-helm-alerts.ts',
    'packages/cli/src/templates/scaffold-helm-templates.ts',
  ].map((template) => ({ template, since: '33.2.0', none: CHART_LABELS_WHY })),
  ...[
    'docker/helm/templates/migrate-networkpolicy.yaml',
    'docker/helm/templates/networkpolicy.yaml',
    'docker/helm/values.yaml',
    'packages/cli/src/templates/scaffold-helm-fences.ts',
    'packages/cli/src/templates/scaffold-helm.ts',
  ].map((template) => ({ template, since: '33.2.0', none: CHART_MIGRATE_FENCE_WHY })),
  {
    template: 'packages/cli/src/templates/island.ts',
    since: '33.2.0',
    none: 'two string concatenations in the generator are template literals now; x g island writes the same bytes for every --effect, so no app file changes',
  },
  // The corrections of ci.yml, each carried; what is left of the change is a saving (CI_SCOPE_WHY).
  ...['.github/workflows/ci.yml', `${CLI_TEMPLATES}/github/ci.yml.ts`].flatMap((template) => [
    { template, since: '33.2.0', codemod: 'ci-frozen-install' },
    { template, since: '33.2.0', codemod: 'ci-dead-plan' },
    { template, since: '33.2.0', none: CI_SCOPE_WHY },
  ]),
  {
    template: '.github/workflows/ci.yml',
    since: '33.2.0',
    codemod: 'ci-alarm-repo',
  },
  { template: `${CLI_TEMPLATES}/github/ci-schedule.ts`, since: '33.2.0', codemod: 'ci-alarm-repo' },
  { template: `${CLI_TEMPLATES}/github/ci-scope.ts`, since: '33.2.0', codemod: 'ci-dead-plan' },
  { template: `${CLI_TEMPLATES}/github/ci-scope.ts`, since: '33.2.0', none: CI_SCOPE_WHY },
  ...['bin/setup.ts', `${CLI_TEMPLATES}/scaffold-bin.ts`].map((template) => ({
    template,
    since: '33.2.0',
    codemod: 'ci-frozen-install',
  })),
  { template: '.env.development', since: '33.2.0', codemod: 'dev-session-secret' },
  { template: 'package.json', since: '33.2.0', codemod: 'advisory-overrides' },
  { template: 'biome.json', since: '33.2.0', none: FLOATING_PROMISES_WHY },
  // One template, three files: the overrides, the development env and the Biome config.
  ...['advisory-overrides', 'dev-session-secret'].map((codemod) => ({
    template: `${CLI_TEMPLATES}/scaffold-repo.ts`,
    since: '33.2.0',
    codemod,
  })),
  {
    template: `${CLI_TEMPLATES}/scaffold-repo.ts`,
    since: '33.2.0',
    none: FLOATING_PROMISES_WHY,
  },
  ...[
    '.github/workflows/image.yml',
    `${CLI_TEMPLATES}/github/image.yml.ts`,
    'README.md',
    `${CLI_TEMPLATES}/scaffold-docs.ts`,
  ].map((template) => ({ template, since: '33.2.0', none: REGISTRY_WHY })),
  // The README's other new row describes ci.yml's scopes.
  ...['README.md', `${CLI_TEMPLATES}/scaffold-docs.ts`].map((template) => ({
    template,
    since: '33.2.0',
    none: CI_SCOPE_WHY,
  })),
  ...[
    ...[
      'actions/archive-post.ts',
      'actions/archive-post.test.ts',
      'entity.ts',
      'entity.test.ts',
      'live/post-list.ts',
      'live/post-list.live.test.ts',
      'repo.ts',
      'repo.test.ts',
      'service.ts',
      'service.test.ts',
      'ui.test.ts',
    ].map((file) => `${POST}/${file}`),
    'packages/i18n/catalogs/en.json',
    `${CLI_TEMPLATES}/resource-archive.ts`,
    `${CLI_TEMPLATES}/resource-service.ts`,
  ].map((template) => ({ template, since: '33.2.0', none: ARCHIVE_WHY })),
  ...[
    `${POST}/jobs/reindex-post.ts`,
    `${POST}/jobs/reindex-post.test.ts`,
    `${CLI_TEMPLATES}/resource-reindex.ts`,
  ].map((template) => ({ template, since: '33.2.0', none: REINDEX_WHY })),
  ...['action-tests.ts', 'job.ts', 'job-body-test.ts', 'unwritten.ts'].map((file) => ({
    template: `${CLI_TEMPLATES}/${file}`,
    since: '33.2.0',
    none: UNWRITTEN_WHY,
  })),
  {
    template: 'packages/cli/src/templates/sign-in-oidc.ts',
    since: '33.2.0',
    none: "comments only: x g sign-in --oidc now names emailDomains beside the client, for a company's own issuer. Which addresses an issuer may assert is each app's own answer, so x upgrade cannot write it; the generated code is the same.",
  },
  ...[
    'action-tests.ts',
    'entity-tests.ts',
    'entity.ts',
    'form-fields.ts',
    'query-slice.ts',
    'query-tests.ts',
    'query.ts',
    'resource-create.ts',
    'resource-form-island.ts',
    'resource-page-db.ts',
    'resource-page.ts',
    'resource.ts',
    'row-shape.ts',
    'slice-foundation.ts',
  ].map((file) => ({
    template: `${CLI_TEMPLATES}/${file}`,
    since: '33.2.0',
    none: GENERATOR_WHY,
  })),
  { template: `${POST}/actions/create-post.test.ts`, since: '33.2.0', none: GENERATOR_WHY },
  ...[
    `${POST}/post-form.island.tsx`,
    `${POST}/post-form.island.test.ts`,
    'apps/web/app/posts/page.tsx',
  ].map((template) => ({ template, since: '33.2.0', none: FORM_WORDING_WHY })),
  ...[
    'apps/web/app/dashboard/page.test.ts',
    'apps/web/app/posts/page.test.ts',
    `${CLI_TEMPLATES}/scaffold-dashboard-bare.ts`,
    `${CLI_TEMPLATES}/scaffold-dashboard-example-tests.ts`,
    `${CLI_TEMPLATES}/shapes/dashboard-motion.ts`,
    `${CLI_TEMPLATES}/shapes/offline.ts`,
    `${CLI_TEMPLATES}/route.ts`,
  ].map((template) => ({ template, since: '33.2.0', none: BUDGET_TEST_WHY })),
  ...[
    'apps/web/app/posts/[id]/page.tsx',
    `${CLI_TEMPLATES}/shapes/dashboard-detail.ts`,
    `${CLI_TEMPLATES}/route.ts`,
  ].map((template) => ({ template, since: '33.2.0', none: BUDGET_PARAMS_WHY })),
  ...['apps/web/site/page.module.scss', `${CLI_TEMPLATES}/scaffold-site.ts`].map((template) => ({
    template,
    since: '33.2.0',
    none: HOVER_WHY,
  })),
  ...[
    'guards/shipped.json',
    'AGENTS.md',
    'CLAUDE.md',
    'x.verify.json',
    `${CLI_TEMPLATES}/scaffold-guards.ts`,
    `${CLI_TEMPLATES}/scaffold-docs.ts`,
  ].map((template) => ({ template, since: '33.2.0', none: UNAWAITED_ENQUEUE_WHY })),
  ...['apps/web/exercise.ts', `${CLI_TEMPLATES}/scaffold-exercise.ts`].map((template) => ({
    template,
    since: '33.2.0',
    none: "the new app's exercise.ts says its own health action reads nothing, which the gate now warns about; an app's exercise.ts is its own answers, and the warning prints the entry to paste",
  })),
  {
    template: `${CLI_TEMPLATES}/sign-in-runtime.ts`,
    since: '33.2.0',
    none: RUNTIME_SPLICE_WHY,
  },
  ...['.claude/hooks/format-edited.ts', `${CLI_TEMPLATES}/scaffold-claude-hook.ts`].map(
    (template) => ({ template, since: '33.2.0', none: HOOK_SPELLING_WHY }),
  ),
  ...[
    'apps/web/app/dashboard/page.tsx',
    'packages/cli/src/templates/resource-page.ts',
    'packages/cli/src/templates/scaffold-dashboard-shared.ts',
    'packages/cli/src/templates/shapes/dashboard-motion.ts',
    'packages/cli/src/templates/shapes/offline.ts',
  ].map((template) => ({ template, since: '33.2.0', codemod: 'island-budgets' })),
];
