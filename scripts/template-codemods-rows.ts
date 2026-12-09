// The answer `scripts/template-codemods.ts` asks of every scaffold-owned template a release
// changes: the codemod that carries an app across (`packages/cli/src/codemods/<id>.ts`, listed in
// `codemods/index.ts` with the same `since`), or the written reason no app needs one. One row per
// template per release; a row at or below the last release tag is history and binds nothing.
import { TEMPLATE_CODEMOD_ROWS_31_40 } from './template-codemods-rows-31.40';
import { TEMPLATE_CODEMOD_HISTORY } from './template-codemods-rows-history';

export type TemplateCodemodRow =
  | { readonly template: string; readonly since: string; readonly codemod: string }
  | { readonly template: string; readonly since: string; readonly none: string };

const BRIEF_TYPECHECK_WHY =
  "an agent brief now names bunx x verify --only typecheck, which queues in the machine ledger; an existing app's brief still names bun run typecheck, which keeps working, and its .claude files are the app's to edit, so x upgrade leaves them alone";

const WORKER_BRIEF_WHY =
  "the agent briefs now tell a worker with a file set to skip the gate and stop allowing the raw typecheck and lint scripts; an existing app's .claude files are the app's to edit and keep working, so x upgrade leaves them alone";

const QUERY_VIEW_WHY =
  "x g query and x g resource now answer the slice's View; an existing app's reads are its own code and keep answering the row they always did — narrowing them would drop fields a deployed client may read, so x upgrade leaves them alone";

const PROCESSES_COMPOSE_WHY =
  "new apps' compose declares cpus per role and init: true, and carries the tcp_migrate_req sysctl commented out (Docker refuses it below Linux 5.14); an existing compose with no cpus runs one process as before, one that already sets cpus of 2 or more runs that many and pins ULTIMATE_PROCESSES=1 to keep one or adds the sysctl on a kernel that has it (x doctor names the count), and sizing a container's CPU and memory is the app's decision, so x upgrade leaves it alone (wiki/Upgrading.md)";

const PROCESSES_HELM_WHY =
  'new charts pin ULTIMATE_PROCESSES=1 on every role; an existing chart sets no CPU limit, so auto already resolves to one process per pod, and the pin only states it, so x upgrade leaves the chart alone';

const SHAPE_ONLY_WHY =
  "x new --shape output only; an existing app's pages, styles and package.json are its own code and keep working, so x upgrade leaves them alone";

const KIT_MANAGED_WHY =
  'a managed agent-kit file: the installed `x kit`, which every hop runs after its codemods, writes it, and `x verify` refuses an edit in place (X_KIT_DRIFT)';

export const TEMPLATE_CODEMOD_ROWS: readonly TemplateCodemodRow[] = [
  ...TEMPLATE_CODEMOD_HISTORY,
  // Major 32 adopts Solid 2 (CHANGELOG entry 27): the pins and jsxImportSource, the renderer's
  // imports, and the two functions ui's runtime seam gained, each its own codemod.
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
  {
    template: 'package.json',
    since: '31.64.0',
    none: 'the root `solid-js` pin moves to 1.9.20, what x new writes; an existing app retains its installed versions, and its own dependency ranges are its to set, so x upgrade leaves it alone',
  },
  {
    template: 'packages/cli/src/templates/scaffold-repo.ts',
    since: '31.64.0',
    none: 'x new now writes the solid-js 1.9.20 pin; an existing app keeps its own pins, so x upgrade leaves the app files alone',
  },
  {
    template: 'biome.json',
    since: '31.57.0',
    none: 'the merge moves only the `$schema` editor hint to 2.6.8; an existing app keeps its installed Biome and its own config remains valid, so no codemod moves an app file',
  },
  {
    template: 'package.json',
    since: '31.57.0',
    none: 'the root `@biomejs/biome` pin moves to 2.6.8 and `solid-js` to 1.9.19, what x new writes and x doctor reads; an existing app retains its installed versions, and its own dependency ranges are its to set, so x upgrade leaves it alone',
  },
  {
    template: 'packages/cli/src/templates/scaffold-repo.ts',
    since: '31.57.0',
    none: 'x new now writes the 2.6.8 Biome pin and schema URL and the solid-js 1.9.19 pin; an existing app keeps its valid Biome config and its own pins, so x upgrade leaves the app files alone',
  },
  {
    template: 'packages/cli/src/templates/sign-in-action-tests.ts',
    since: '31.58.0',
    none: 'generated sign-in tests now ignore the per-submission x_answer parameter when checking the redirect destination; existing app-owned tests may need the same adjustment if they assert the full redirect URL, but their helpers and assertions can be customized, so x upgrade leaves them to the app',
  },
  ...['.gitignore', 'packages/cli/src/templates/scaffold-repo.ts'].map((template) => ({
    template,
    since: '31.54.0',
    codemod: 'agent-worktrees-gitignore',
  })),
  ...['data', 'server', 'shape', 'web'].map((name) => ({
    template: `.claude/agents/${name}.md`,
    since: '31.53.0',
    codemod: 'agent-kit',
  })),
  ...[
    '.claude/agents/audit.md',
    '.claude/kit.json',
    '.claude/skills/design-research/SKILL.md',
    '.claude/skills/feature/SKILL.md',
    '.claude/skills/planx/SKILL.md',
    '.claude/skills/upgrade/SKILL.md',
    '.claude/skills/verify/SKILL.md',
  ].map((template) => ({ template, since: '31.53.0', none: KIT_MANAGED_WHY })),
  // The audit agent stops running branch tests; feature and planx merge only on every required check.
  ...[
    '.claude/agents/audit.md',
    '.claude/skills/feature/SKILL.md',
    '.claude/skills/planx/SKILL.md',
  ].map((template) => ({ template, since: '31.53.1', none: KIT_MANAGED_WHY })),
  { template: '.claude/README.md', since: '31.53.0', codemod: 'agent-kit' },
  ...['apps/web/DESIGN.md', 'packages/cli/src/templates/scaffold-design.ts'].map((template) => ({
    template,
    since: '31.53.0',
    none: 'x new writes an app-owned DESIGN.md stub the design-research skill fills; it is never managed, so an existing app writes its own when it wants one',
  })),
  {
    template: 'packages/cli/src/templates/motion-scale.ts',
    since: '31.53.0',
    none: 'the shared duration/easing snap table is embedded in the new report-only guards and read by x design research; it writes no app file',
  },
  ...['guards/shipped.json', 'packages/cli/src/templates/scaffold-guards.ts'].map((template) => ({
    template,
    since: '31.53.0',
    none: 'the five new guards run built in as warnings in an existing app; only x new writes their error rows into guards/shipped.json, because a stricter row written on upgrade would be a break on 31.x',
  })),
  // Major 32: the motion, effect and repo-unbounded guards gate in every app; `motion-guards-error`
  // and `repo-unbounded-error` lift an app's warning rows and report-only vendored copies.
  ...['guards/shipped.json', 'packages/cli/src/templates/scaffold-guards.ts'].map((template) => ({
    template,
    since: '32.0.0',
    codemod: 'motion-guards-error',
  })),
  ...['x.verify.json', 'packages/cli/src/templates/scaffold-verify-floor.ts'].map((template) => ({
    template,
    since: '31.53.0',
    codemod: 'agents-md-budget',
  })),
  ...[
    'apps/web/app/dashboard/page.tsx',
    'apps/web/app/dashboard/page.test.ts',
    'apps/web/app/dashboard/dashboard-motion.island.tsx',
    'apps/web/app/dashboard/dashboard-motion.island.test.ts',
    'apps/web/app/dashboard/dashboard-motion.island.states.ts',
    'apps/web/app/dashboard/dashboard-motion.module.scss',
    'apps/web/app/posts/page.module.scss',
    'apps/web/app/posts/[id]/page.module.scss',
    'apps/web/site/page.tsx',
    'apps/web/site/page.module.scss',
    'apps/web/site/landing-motion.test.ts',
    'apps/web/site/posts/[slug]/page.module.scss',
    'apps/web/shared/site-frame.module.scss',
    'package.json',
    'packages/i18n/catalogs/en.json',
    'packages/cli/src/templates/shapes/blog.ts',
    'packages/cli/src/templates/shapes/blog-site.ts',
    'packages/cli/src/templates/shapes/content.ts',
    'packages/cli/src/templates/shapes/content-site.ts',
    'packages/cli/src/templates/shapes/dashboard.ts',
    'packages/cli/src/templates/shapes/dashboard-detail.ts',
    'packages/cli/src/templates/shapes/dashboard-motion.ts',
    'packages/cli/src/templates/shapes/landing-motion.ts',
    'packages/cli/src/templates/shapes/saas.ts',
  ].map((template) => ({ template, since: '31.53.0', none: SHAPE_ONLY_WHY })),
  {
    template: 'packages/cli/src/templates/island.ts',
    since: '31.53.0',
    none: 'written only by x g island --effect',
  },
  { template: '.claude/settings.json', since: '31.53.0', codemod: 'settings-kit-allow' },
  {
    template: 'packages/cli/src/templates/scaffold-claude.ts',
    since: '31.53.0',
    codemod: 'settings-kit-allow',
  },
  ...['AGENTS.md', 'CLAUDE.md', 'packages/cli/src/templates/scaffold-docs.ts'].map((template) => ({
    template,
    since: '31.53.0',
    codemod: 'docs-visual-quality',
  })),
  {
    template: 'biome.json',
    since: '31.50.0',
    none: 'the merge moves only the `$schema` editor hint to 2.6.6; an existing app keeps its installed Biome and its own config remains valid, so no codemod moves an app file',
  },
  {
    template: 'package.json',
    since: '31.50.0',
    none: 'the root `@biomejs/biome` pin moves to 2.6.6 (D9), what x new writes and x doctor reads; an existing app retains its installed Biome, and its own dependency range is its to set, so x upgrade leaves it alone',
  },
  {
    template: 'packages/cli/src/templates/scaffold-repo.ts',
    since: '31.50.0',
    none: 'x new now writes the 2.6.6 Biome pin and schema URL (D9); an existing app keeps its valid Biome config and its own pin, so x upgrade leaves the app files alone',
  },
  ...[
    'packages/cli/src/templates/scaffold-helm-templates.ts',
    'docker/helm/templates/_helpers.tpl',
  ].map((template) => ({ template, since: '31.49.0', none: PROCESSES_HELM_WHY })),
  ...[
    'packages/cli/src/templates/scaffold-gitattributes.ts',
    'packages/cli/src/templates/scaffold-bin.ts',
    '.gitattributes',
    'bin/setup.ts',
    'apps/web/api/index.ts',
    'apps/web/exercise.ts',
    'apps/web/shared/roles.ts',
    'packages/db/src/client.ts',
  ].map((template) => ({ template, since: '31.49.0', codemod: 'merge-drivers' })),
  {
    template: 'packages/cli/src/templates/scaffold-docs.ts',
    since: '31.49.0',
    codemod: 'docs-worker-commands',
  },
  { template: 'CLAUDE.md', since: '31.49.0', codemod: 'docs-worker-commands' },
  { template: 'AGENTS.md', since: '31.49.0', codemod: 'docs-worker-commands' },
  ...[
    'packages/cli/src/templates/scaffold-claude.ts',
    'packages/cli/src/templates/scaffold-claude-commands.ts',
    '.claude/README.md',
    '.claude/settings.json',
    '.claude/commands/feature.md',
    '.claude/commands/verify.md',
  ].map((template) => ({ template, since: '31.49.0', none: WORKER_BRIEF_WHY })),
  {
    template: 'README.md',
    since: '31.49.0',
    none: "README.md gains a paragraph on merging two features' generated files; a README is the app's own prose, and an existing app reads the same rule on the wiki's Many-Agents page, so x upgrade leaves it alone",
  },
  {
    template: 'packages/cli/src/templates/scaffold-docs.ts',
    since: '31.48.0',
    codemod: 'docs-many-agents',
  },
  { template: 'CLAUDE.md', since: '31.48.0', codemod: 'docs-many-agents' },
  { template: 'AGENTS.md', since: '31.48.0', codemod: 'docs-many-agents' },
  {
    template: 'packages/cli/src/templates/scaffold-claude-agents.ts',
    since: '31.48.0',
    none: BRIEF_TYPECHECK_WHY,
  },
  {
    template: 'packages/cli/src/templates/scaffold-claude-commands.ts',
    since: '31.48.0',
    none: BRIEF_TYPECHECK_WHY,
  },
  {
    template: '.claude/agents/data.md',
    since: '31.48.0',
    none: BRIEF_TYPECHECK_WHY,
  },
  {
    template: '.claude/agents/server.md',
    since: '31.48.0',
    none: BRIEF_TYPECHECK_WHY,
  },
  {
    template: '.claude/agents/web.md',
    since: '31.48.0',
    none: BRIEF_TYPECHECK_WHY,
  },
  {
    template: '.claude/commands/feature.md',
    since: '31.48.0',
    none: BRIEF_TYPECHECK_WHY,
  },
  {
    template: 'packages/cli/src/templates/github/ci.yml.ts',
    since: '31.47.0',
    codemod: 'ci-weekly-schedule',
  },
  {
    template: 'packages/cli/src/templates/github/ci-schedule.ts',
    since: '31.47.0',
    codemod: 'ci-weekly-schedule',
  },
  {
    template: 'packages/cli/src/templates/github/dependabot.yml.ts',
    since: '31.47.0',
    codemod: 'ci-weekly-schedule',
  },
  {
    template: '.github/workflows/ci.yml',
    since: '31.47.0',
    codemod: 'ci-weekly-schedule',
  },
  {
    template: '.github/dependabot.yml',
    since: '31.47.0',
    codemod: 'ci-weekly-schedule',
  },
  {
    template: 'packages/cli/src/templates/sign-in-shared.ts',
    since: '31.46.0',
    none: "x new's destroySession now answers a browser form with native: { success: (output) => output.next } and sign-in-flow.ts drops landAt (D10); an existing app's landAt still sends the 303 through setRedirect, which the native answer honours too, so it keeps working unchanged — the optional move is in wiki/Upgrading.md",
  },
  {
    template: 'packages/cli/src/templates/sign-in-password.ts',
    since: '31.46.0',
    none: "x new's createSession and confirmSession declare native: { success: (output) => output.next } in place of landAt (D10); an existing app's landAt-based actions still answer its forms with a 303, and rewriting an action an app owns is not a safe mechanical edit — the optional move is in wiki/Upgrading.md",
  },
  {
    template: 'packages/cli/src/templates/sign-in-action-tests.ts',
    since: '31.46.0',
    none: "x new's sign-in action tests post the browser form through httpServer and toRoute so the native answer runs (D10); an existing app's tests assert its own landAt redirect, which still holds, so its files stay correct as written",
  },
  {
    template: 'biome.json',
    since: '31.45.0',
    none: 'the merge updates only the `$schema` editor hint; an existing app keeps its installed Biome and its own config remains valid, so no codemod moves an app file',
  },
  {
    template: 'package.json',
    since: '31.45.0',
    none: "the root `@biomejs/biome` pin moves to 2.6.4 and every @ultimat3/* is written exact (D9), what x upgrade writes and x doctor's X_FRAMEWORK_PIN_RANGE asks for; an existing app retains its Biome, and its caret is moved exact by its next x upgrade hop, while x doctor names the line and the version",
  },
  {
    template: 'packages/cli/src/templates/scaffold-repo.ts',
    since: '31.45.0',
    none: 'x new now writes the 2.6.4 Biome pin and schema URL and every @ultimat3/* exact (D9); an existing app retains its valid Biome config, while its caret is moved exact by its next x upgrade hop and x doctor names the line and the version until then',
  },
  {
    template: 'packages/cli/src/templates/github/ci.yml.ts',
    since: '31.45.0',
    codemod: 'ci-artifact-retention',
  },
  {
    template: '.github/workflows/ci.yml',
    since: '31.45.0',
    codemod: 'ci-artifact-retention',
  },
  ...TEMPLATE_CODEMOD_ROWS_31_40,
  {
    template: 'packages/cli/src/templates/github/actions.ts',
    since: '31.43.0',
    codemod: 'ci-pinned-actions',
  },
  {
    template: 'packages/cli/src/templates/github/ci.yml.ts',
    since: '31.43.0',
    codemod: 'ci-pinned-actions',
  },
  {
    template: 'packages/cli/src/templates/github/image.yml.ts',
    since: '31.43.0',
    codemod: 'ci-pinned-actions',
  },
  {
    template: '.github/workflows/ci.yml',
    since: '31.43.0',
    codemod: 'ci-pinned-actions',
  },
  {
    template: '.github/workflows/image.yml',
    since: '31.43.0',
    codemod: 'ci-pinned-actions',
  },
  {
    template: 'packages/cli/src/templates/shapes/agent-prompt.ts',
    since: '31.44.0',
    none: "the agent shape's eval now refuses an edited template under its old version with X_EVAL_BASELINE_MISSING (re-record after bumping version), checked inside the one test that re-records, and files its baseline per version; an app's eval test, evals file and prompt are the author's — the old ones still gate on the scores and the hash, failing as X_TEST_FAILED rather than with the coded fix, so nothing breaks across the upgrade",
  },
  {
    template: 'apps/web/app/assistant/prompts/suggest-title.ts',
    since: '31.44.0',
    none: "the agent shape's eval now refuses an edited template under its old version with X_EVAL_BASELINE_MISSING (re-record after bumping version), checked inside the one test that re-records, and files its baseline per version; an app's eval test, evals file and prompt are the author's — the old ones still gate on the scores and the hash, failing as X_TEST_FAILED rather than with the coded fix, so nothing breaks across the upgrade",
  },
  {
    template: 'apps/web/app/assistant/prompts/suggest-title.evals.ts',
    since: '31.44.0',
    none: "the agent shape's eval now refuses an edited template under its old version with X_EVAL_BASELINE_MISSING (re-record after bumping version), checked inside the one test that re-records, and files its baseline per version; an app's eval test, evals file and prompt are the author's — the old ones still gate on the scores and the hash, failing as X_TEST_FAILED rather than with the coded fix, so nothing breaks across the upgrade",
  },
  {
    template: 'apps/web/app/assistant/prompts/suggest-title.eval.test.ts',
    since: '31.44.0',
    none: "the agent shape's eval now refuses an edited template under its old version with X_EVAL_BASELINE_MISSING (re-record after bumping version), checked inside the one test that re-records, and files its baseline per version; an app's eval test, evals file and prompt are the author's — the old ones still gate on the scores and the hash, failing as X_TEST_FAILED rather than with the coded fix, so nothing breaks across the upgrade",
  },
  {
    template: 'packages/cli/src/templates/shapes/offline.ts',
    since: '31.44.0',
    none: "the offline shape's /posts budget moves 155kb → 156kb for a new app: core's uuidV7 grew 12 B in each chunk (a pre-1970 clock mints at timestamp 0). An existing app keeps its own budget; one that lands over it gets X_BUDGET_EXCEEDED naming the measured bytes, and raises its budget there with the reason",
  },
  {
    template: 'apps/web/app/posts/page.tsx',
    since: '31.44.0',
    none: "the offline shape's /posts budget moves 155kb → 156kb for a new app: core's uuidV7 grew 12 B in each chunk (a pre-1970 clock mints at timestamp 0). An existing app keeps its own budget; one that lands over it gets X_BUDGET_EXCEEDED naming the measured bytes, and raises its budget there with the reason",
  },
  {
    template: 'apps/web/app/posts/page.test.ts',
    since: '31.44.0',
    none: "the offline shape's /posts budget moves 155kb → 156kb for a new app: core's uuidV7 grew 12 B in each chunk (a pre-1970 clock mints at timestamp 0). An existing app keeps its own budget; one that lands over it gets X_BUDGET_EXCEEDED naming the measured bytes, and raises its budget there with the reason",
  },
  {
    template: 'packages/cli/src/templates/shapes/overlay.ts',
    since: '31.47.0',
    none: "the shape overlay's own keyed-record guard became core's isJsonObject (one home, X_HELPER_COPY); it runs inside x new and emits byte-identical files, so an app holds nothing that changed",
  },
  {
    template: 'packages/cli/src/templates/scaffold-suites.ts',
    since: '31.47.1',
    codemod: 'e2e-suite-floor',
  },
  {
    template: 'README.md',
    since: '31.47.0',
    none: "the scaffold's prose now says CI also runs weekly; ci-weekly-schedule carries the behaviour, and an app's own docs are its to edit, so x upgrade leaves them alone",
  },
  {
    template: 'packages/cli/src/templates/scaffold-docs.ts',
    since: '31.47.0',
    none: "the scaffold's prose now says CI also runs weekly; ci-weekly-schedule carries the behaviour, and an app's own docs are its to edit, so x upgrade leaves them alone",
  },
  {
    template: 'docker/docker-compose.prod.yml',
    since: '31.49.0',
    none: `the specimen's replicator now ships at replicas: 0, as sync and the chart's replicator do; x new writes no replicator service at all, and an app that runs one turned realtime on and configured Postgres for it, so rewriting its replica count would switch a working change feed off. Also: ${PROCESSES_COMPOSE_WHY}`,
  },
  ...[
    'packages/cli/src/templates/query.ts',
    'packages/cli/src/templates/query-slice.ts',
    'packages/cli/src/templates/resource-page.ts',
    'apps/web/app/post/live/post-list.ts',
    'apps/web/app/post/live/post-list.test.ts',
    'apps/web/app/post/live/post-list.live.test.ts',
    'apps/web/app/posts/page.tsx',
  ].map((template) => ({ template, since: '31.49.0', none: QUERY_VIEW_WHY })),
  ...['packages/cli/src/templates/scaffold-repo.ts', 'package.json'].map((template) => ({
    template,
    since: '31.49.0',
    none: 'new apps declare @ultimat3/realtime at the framework pin; an existing app that imports it adds it once with bun add --exact at its @ultimat3/core pin, and one that does not never needs it, so x upgrade leaves the dependency set alone',
  })),
  ...[
    'packages/cli/src/templates/shapes/realtime.ts',
    'packages/cli/src/templates/shapes/offline.ts',
  ].map((template) => ({
    template,
    since: '31.49.0',
    none: "the @ultimat3/realtime dependency these shapes added moved into every scaffold's package.json; x new writes the same package.json for both shapes",
  })),
  {
    template: 'packages/cli/src/templates/scaffold-container-compose.ts',
    since: '31.49.0',
    none: `new apps pin the compose database image by digest; an existing app's docker-compose.yml runs a live database on the tag it chose, and moving that image is a backup-first operation the app decides, so x upgrade leaves it alone. Also: ${PROCESSES_COMPOSE_WHY}`,
  },
  {
    template: 'packages/cli/src/templates/scaffold-test-services.ts',
    since: '31.49.0',
    none: "x new now keys the test services' ports and compose project by the checkout root as well as the name; an existing app's docker-compose.test.yml and .env.test keep working as written, and renaming its project would orphan the containers it already runs, so x upgrade leaves them alone",
  },
  ...[
    'packages/cli/src/templates/sign-in-action-tests.ts',
    'packages/cli/src/templates/sign-in-oidc-mfa.ts',
    'packages/cli/src/templates/sign-in-oidc.ts',
    'packages/cli/src/templates/sign-in-password.ts',
  ].map((template) => ({
    template,
    since: '31.49.0',
    none: "x g sign-in --oidc now also writes the second-factor leg and passes mfaPath, and both shapes hold the second-factor challenge in auth's own __Host-x_mfa cookie; a sign-in an app already generated is its own code and keeps signing in as it did with its own cookie, so x upgrade leaves them alone",
  })),
  {
    template: 'packages/cli/src/templates/sign-in-challenge.ts',
    since: '31.49.0',
    none: "x g sign-in now holds the second-factor challenge in auth's own cookie for both shapes; an existing app's sign-in-challenge.ts is its own code and keeps working with its own cookie, so x upgrade leaves it alone",
  },
  ...[
    'packages/cli/src/templates/catalog-barrel.ts',
    'packages/cli/src/templates/locales.ts',
    'packages/cli/src/templates/scaffold-i18n.ts',
  ].map((template) => ({
    template,
    since: '31.53.0',
    none: 'x new still writes flat catalogs and the same index; the split form (catalogs/<locale>/ with its barrel) is opt-in, and x i18n split writes it and rewrites the index import for the app that asks, so x upgrade leaves a flat app alone',
  })),
  {
    template: 'packages/cli/src/templates/scaffold-gitattributes.ts',
    since: '31.53.0',
    none: "the catalog merge rule widened to catalogs/**/*.json plus each split locale's barrel; an existing app's catalogs/*.json rule still covers its flat files, and x i18n split widens that line in the app that splits, so x upgrade leaves .gitattributes alone",
  },
  {
    template: '.gitattributes',
    since: '31.53.0',
    none: "the catalog merge rule widened to catalogs/**/*.json plus each split locale's barrel; an existing app's catalogs/*.json rule still covers its flat files, and x i18n split widens that line in the app that splits, so x upgrade leaves .gitattributes alone",
  },
  {
    template: 'packages/cli/src/templates/shapes/offline.ts',
    since: '31.53.0',
    none: "the offline shape's /posts budget moves 156kb → 157kb for a new app: the page boot keeps the live cursor's sig (+253 B, #1280). An existing app keeps its own budget; one that lands over it gets X_BUDGET_EXCEEDED naming the measured bytes, and raises its budget there with the reason",
  },
  {
    template: 'apps/web/app/posts/page.tsx',
    since: '31.53.0',
    none: "the offline shape's /posts budget moves 156kb → 157kb for a new app: the page boot keeps the live cursor's sig (+253 B, #1280). An existing app keeps its own budget; one that lands over it gets X_BUDGET_EXCEEDED naming the measured bytes, and raises its budget there with the reason",
  },
  {
    template: 'apps/web/app/posts/page.test.ts',
    since: '31.53.0',
    none: "the offline shape's /posts budget moves 156kb → 157kb for a new app: the page boot keeps the live cursor's sig (+253 B, #1280). An existing app keeps its own budget; one that lands over it gets X_BUDGET_EXCEEDED naming the measured bytes, and raises its budget there with the reason",
  },
  {
    template: 'docker/docker-compose.dev.yml',
    since: '31.57.0',
    none: 'new dev stacks use Versity Gateway v1.11.0; the app still speaks the same S3 API to existing v1.10.0 stacks, so their Compose files keep their pins',
  },
  {
    template: 'docker/docker-compose.test.yml',
    since: '31.57.0',
    none: 'new test stacks use Versity Gateway v1.11.0; existing v1.10.0 stacks still serve the same S3 test API with the same bucket bootstrap, so no image rewrite is required',
  },
];
