// The answers `scripts/template-codemods.ts` asks for, one row each per release: for a scaffold-owned
// template a release changes, the codemod that carries an app across (`packages/cli/src/codemods/<id>.ts`,
// listed in `codemods/index.ts` with the same `since`) or the written reason no app needs one; for a
// codemod repaired under the `since` it shipped with, why no app runs it again.
//
// A row at or below the last release tag binds nothing: delete it (`git log -p` keeps it).
import { CODEMOD_DIR } from './template-codemods-repaired';

export type TemplateCodemodRow =
  | { readonly template: string; readonly since: string; readonly codemod: string }
  | { readonly template: string; readonly since: string; readonly none: string };

const LISTS_WHAT_IT_LEAVES_WHY =
  'it now lists what it leaves as it is; an app past its release is not asked again about each choice it made since: x doctor names any change it would still make there, and x upgrade codemods --from 31.0.0 --to 33.3.0 --dry-run lists the rest (wiki/Upgrading.md)';

const SETUP_CHECK_WHY =
  'predev and preverify ask bin/setup.ts --check, which only names bun run setup when nothing is installed; an existing app is set up and its scripts are its own, so x upgrade leaves both files alone';

const ONE_WRITE_WHY =
  "the generated form does not send the same text twice within a second unless the first try failed, and its message says to check what was entered; an existing app's form, its text and its tests are its own code and keep working, so x upgrade leaves them alone";

const CONTRACT_BASE_WHY =
  'the gate job fetches the history contract-diff compares with; in an existing app that would refuse a break its pull requests from forks pass today, and no app turns red on a minor, so x upgrade leaves the workflow alone and wiki/Upgrading.md has the step to add';

const TEST_SHM_WHY =
  'shm_size is room for the hundreds of test databases an app no longer collects: the first acquire of a run drops the old templates of its family. Compose replaces a container whose file differs, so an edit made by x upgrade in one checkout would take the test Postgres, all its databases in RAM, from the runs of the others, and theirs would take it back; wiki/Upgrading.md has the line to add in every checkout at once';

const IMAGES_BY_DIGEST_WHY =
  'a new app names its Postgres, Redis and NATS by tag and digest; an existing app keeps the images it names, since which server it runs is its own choice, and Compose would replace a container the runs of its other checkouts still use';

const TEST_PORTS_KEEPS_IMAGES_WHY =
  'it moves the same ports in the same files; what changed is that it reads three image names by tag alone too, as the scaffolds before 33.4.0 wrote them, so no app that ran it has anything left to move';

const HEALTH_RARELY_WHY =
  'a running test service is asked for its health twice a minute instead of each second; Compose replaces a container whose file differs, so an edit made by x upgrade in one checkout would take the test Postgres, all its databases in RAM, from the runs of the others, and theirs would take it back; wiki/Upgrading.md has the lines to change in every checkout at once';

export const TEMPLATE_CODEMOD_ROWS: readonly TemplateCodemodRow[] = [
  ...[
    'docker/docker-compose.dev.yml',
    'docker/docker-compose.test.yml',
    'packages/cli/src/templates/pinned-images.ts',
    'packages/cli/src/templates/scaffold-container-compose.ts',
    'packages/cli/src/templates/scaffold-docs.ts',
    'packages/cli/src/templates/scaffold-test-services.ts',
  ].map((template) => ({ template, since: '33.4.0', none: IMAGES_BY_DIGEST_WHY })),
  ...['docker/docker-compose.test.yml', 'packages/cli/src/templates/scaffold-test-services.ts'].map(
    (template) => ({ template, since: '33.4.0', none: HEALTH_RARELY_WHY }),
  ),
  {
    template: `${CODEMOD_DIR}/test-ports.ts`,
    since: '33.4.0',
    none: TEST_PORTS_KEEPS_IMAGES_WHY,
  },
  ...['apps/web/app/posts/page.tsx', 'packages/cli/src/templates/shapes/offline.ts'].map(
    (template) => ({ template, since: '33.3.0', codemod: 'offline-budget' }),
  ),
  ...['docker/docker-compose.test.yml', 'packages/cli/src/templates/scaffold-test-services.ts'].map(
    (template) => ({ template, since: '33.3.0', none: TEST_SHM_WHY }),
  ),
  ...[
    'bin/setup.ts',
    'package.json',
    'packages/cli/src/templates/scaffold-bin.ts',
    'packages/cli/src/templates/scaffold-repo.ts',
  ].map((template) => ({ template, since: '33.3.0', none: SETUP_CHECK_WHY })),
  ...[
    'apps/web/app/post/post-form.island.states.ts',
    'apps/web/app/post/post-form.island.test.ts',
    'apps/web/app/post/post-form.island.tsx',
    'packages/cli/src/templates/form-fields.ts',
    'packages/cli/src/templates/resource-form-island.ts',
    'packages/cli/src/templates/resource.ts',
    'packages/cli/src/templates/shapes/offline-form.ts',
    'packages/i18n/catalogs/en.json',
  ].map((template) => ({ template, since: '33.3.0', none: ONE_WRITE_WHY })),
  ...[
    '.github/workflows/ci.yml',
    'packages/cli/src/templates/github/ci-scope.ts',
    'packages/cli/src/templates/github/ci.yml.ts',
  ].map((template) => ({ template, since: '33.3.0', none: CONTRACT_BASE_WHY })),
  ...[
    'agent-worktrees-gitignore',
    'agents-dev-mcp',
    'authenticator-session-refusal',
    'biome-no-default-export',
    'bunfig-island-coverage',
    'chart-dashboard',
    'ci-artifact-retention',
    'ci-weekly-schedule',
    'define-error-leaf',
    'docs-ci-parts',
    'docs-env-guard',
    'docs-gate-prose',
    'docs-island-rows',
    'docs-shipped-guards',
    'docs-test-services',
    'format-edited-hook',
    'helm-alerts-deploy',
    'helm-alerts-descriptions',
    'helm-alerts-objective',
    'merge-drivers',
    'migrate-job-ordered',
    'repro-gitignore',
    'test-ports',
    'test-services',
    'theme-toggle-mount-over',
  ].map((id) => ({
    template: `${CODEMOD_DIR}/${id}.ts`,
    since: '33.3.0',
    none: LISTS_WHAT_IT_LEAVES_WHY,
  })),
];
