// The answers `scripts/template-codemods.ts` asks for, one row each per release: for a scaffold-owned
// template a release changes, the codemod that carries an app across (`packages/cli/src/codemods/<id>.ts`,
// listed in `codemods/index.ts` with the same `since`) or the written reason no app needs one; for a
// codemod repaired under the `since` it shipped with, why no app runs it again.
//
// A row at or below the last release tag binds nothing: delete it (`git log -p` keeps it).
export type TemplateCodemodRow =
  | { readonly template: string; readonly since: string; readonly codemod: string }
  | { readonly template: string; readonly since: string; readonly none: string };

const QUEUE_IN_TESTS_WHY =
  "a generated test installs a queue in memory, so the author's first enqueue keeps it green; an existing app's tests are its own and green as they are, and one that enqueues has its queue already";
const FIELD_WHY =
  "each control of a new resource's form sits in its Field, and the page's budget is raised by the measured bytes; an existing app's form, its test and its budget are its own and keep working, and the form without Field stays inside the old budget (94,686 B of 97,280)";
const UNUSED_SLICE_UI_WHY =
  'ui.tsx, its test and the card were imported by nothing but that test, and a new app no longer gets them or the catalog keys only they read; in an existing app they are the app’s own files, so x upgrade deletes nothing';
const SIGN_IN_SEED_WHY =
  "x g sign-in --password writes a development seed with the first person; an app that ran it before has its people, and a seed is the app's own";

const FROZEN_CLOCK_WHY =
  "the new guard runs built in, as a warning, in an existing app; only x new writes its error row into guards/shipped.json, because a stricter row written on upgrade would turn a green app red on a minor. The AGENTS.md row and the 198 B its budget grew by come with it: an app's brief and its budget are its own";

const CONTRACT_FETCH_WHY =
  'a red step written into a workflow that is green would be a stricter gate on a minor: x upgrade names the workflow that gives contract-diff nothing to compare, with the step to paste (doctor-ci-checkout.ts), and wiki/Upgrading.md has the row';

const OFFLINE_RUNTIME_WHY =
  "a new page keeps itself at its first visit instead of being fetched ahead by every visitor; an existing app's pages say what they say, and x build --target static prints how many files a first visit fetches";

const OFFLINE_TEST_WHY =
  "the generated offline test asserts the page itself on site/ and the offline document on app/, where any title passed; an existing app's tests are its own and green as they are, and a stricter one written on upgrade would turn a green app red on a minor";

const PATCH_COMMENT_WHY =
  "a comment only: a patch holds the row as the window's read returned it, where the comment said that the changed row is narrowed. The generated test asserts what it did and is green on either release";

const IMAGES_BY_DIGEST_WHY =
  'a new app names its Postgres, Redis and NATS by tag and digest; an existing app keeps the images it names, since which server it runs is its own choice, and Compose would replace a container the runs of its other checkouts still use';

const TEST_PORTS_KEEPS_IMAGES_WHY =
  'it moves the same ports in the same files; what changed is that it reads three image names by tag alone too, as the scaffolds before 33.4.0 wrote them, so no app that ran it has anything left to move';

const HEALTH_RARELY_WHY =
  'a running test service is asked for its health twice a minute instead of each second; Compose replaces a container whose file differs, so an edit made by x upgrade in one checkout would take the test Postgres, all its databases in RAM, from the runs of the others, and theirs would take it back; wiki/Upgrading.md has the lines to change in every checkout at once';

const BIOME_PIN_WHY =
  'new apps pin Biome 2.6.11 and its matching schema; existing apps can keep the old pair and stay green. Replacing their formatter on upgrade would make previously formatted type aliases fail lint';

const HARDCODED_SECRET_WHY =
  "the new guard runs built in, as a warning, in an existing app; only x new writes its error row into guards/shipped.json, because a stricter row written on upgrade would turn a green app red on a minor. The AGENTS.md row and the 200 B its budget grew by come with it: an app's brief and its budget are its own";

const PINS_2026_12_WHY =
  'new apps pin Solid 2.0.6 and Biome 2.6.12 with its schema; the peer ranges still take the 2.0.5 an existing app pins, and its own Biome pair stays green, so neither is moved under an app on a minor';

const KEY_GRANTS_WHY =
  'a key a person owns does what their roles allow. In an existing app that would widen, on an upgrade nobody read, what the keys already given out may do: who decides that is its owner. The changelog note has the edit, and wiki/MCP-And-AI.md says when it is needed';

const ONLINE_WHY =
  'the app README says how the app goes online and docker/README.md gives the release command a host can run without a shell; both files are the app’s own prose, and the wiki page they point at is read with x docs in any app';

const BACKFILL_COMMENT_WHY =
  'a comment only: the backfill service sets entrypoint and command as it did, which is right behind CMD and behind ENTRYPOINT';

const WHICH_TESTS_PIN_IT_WHY =
  'what changed is which tests of an app hold its Dockerfile to ENTRYPOINT; an app on 33.6.0 has run it, and its tests have told it by now';

export const TEMPLATE_CODEMOD_ROWS: readonly TemplateCodemodRow[] = [
  {
    template: 'packages/cli/src/codemods/docker-command.ts',
    since: '33.7.0',
    none: WHICH_TESTS_PIN_IT_WHY,
  },
  ...[
    'docker/helm/templates/_helpers.tpl',
    'packages/cli/src/templates/scaffold-helm-templates.ts',
  ].map((template) => ({ template, since: '33.7.0', codemod: 'helm-liveness-grace' })),
  ...['biome.json', 'package.json', 'packages/cli/src/templates/scaffold-repo.ts'].map(
    (template) => ({ template, since: '33.6.0', none: PINS_2026_12_WHY }),
  ),
  ...['docker/Dockerfile', 'packages/cli/src/templates/scaffold-container.ts'].map((template) => ({
    template,
    since: '33.6.0',
    codemod: 'docker-command',
  })),
  ...[
    'apps/web/app/auth/agent-token.ts',
    'apps/web/app/auth/agent-token.test.ts',
    'packages/cli/src/templates/scaffold-mcp-endpoint.ts',
  ].map((template) => ({ template, since: '33.6.0', none: KEY_GRANTS_WHY })),
  ...['README.md', 'docker/README.md', 'packages/cli/src/templates/scaffold-docs.ts'].map(
    (template) => ({ template, since: '33.6.0', none: ONLINE_WHY }),
  ),
  ...[
    'docker/docker-compose.prod.yml',
    'packages/cli/src/templates/scaffold-container-compose.ts',
  ].map((template) => ({ template, since: '33.6.0', none: BACKFILL_COMMENT_WHY })),
  ...['docker/Dockerfile', 'packages/cli/src/templates/scaffold-container.ts'].map((template) => ({
    template,
    since: '33.5.0',
    codemod: 'docker-patches',
  })),
  ...[
    'AGENTS.md',
    'CLAUDE.md',
    'guards/shipped.json',
    'packages/cli/src/templates/scaffold-docs.ts',
    'packages/cli/src/templates/scaffold-guards.ts',
    'x.verify.json',
  ].map((template) => ({ template, since: '33.5.0', none: HARDCODED_SECRET_WHY })),
  ...['biome.json', 'package.json', 'packages/cli/src/templates/scaffold-repo.ts'].map(
    (template) => ({ template, since: '33.4.1', none: BIOME_PIN_WHY }),
  ),
  {
    template: 'packages/cli/src/templates/naming.ts',
    since: '33.4.1',
    none: 'Biome only reflowed the GeneratedFile type alias; the generator emits the same files and bytes',
  },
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
    template: 'packages/cli/src/codemods/test-ports.ts',
    since: '33.4.0',
    none: TEST_PORTS_KEEPS_IMAGES_WHY,
  },
  ...['apps/web/app/auth/authenticator.ts', 'packages/cli/src/templates/scaffold-auth.ts'].map(
    (template) => ({ template, since: '33.4.0', codemod: 'dev-viewer-cause' }),
  ),
  ...[
    'apps/web/app/post/actions/archive-post.contract.test.ts',
    'apps/web/app/post/actions/archive-post.test.ts',
    'apps/web/app/post/actions/create-post.contract.test.ts',
    'apps/web/app/post/actions/create-post.test.ts',
    'apps/web/app/post/service.test.ts',
    'packages/cli/src/templates/action-tests.ts',
    'packages/cli/src/templates/resource-archive.ts',
    'packages/cli/src/templates/resource-create.ts',
    'packages/cli/src/templates/resource-service.ts',
    'packages/cli/src/templates/shapes/realtime.ts',
    'packages/cli/src/templates/test-queue.ts',
  ].map((template) => ({ template, since: '33.4.0', none: QUEUE_IN_TESTS_WHY })),
  ...[
    'apps/web/app/post/post-form.island.test.ts',
    'apps/web/app/post/post-form.island.tsx',
    'apps/web/app/posts/page.tsx',
    'packages/cli/src/templates/form-fields.ts',
    'packages/cli/src/templates/resource-form-island.ts',
    'packages/cli/src/templates/resource-page.ts',
    'packages/cli/src/templates/shapes/offline-form.ts',
    'packages/cli/src/templates/shapes/offline.ts',
  ].map((template) => ({ template, since: '33.4.0', none: FIELD_WHY })),
  ...[
    'apps/web/app/post/ui.module.scss',
    'packages/cli/src/templates/resource.ts',
    'packages/cli/src/templates/scaffold-dashboard-catalog.ts',
    'packages/cli/src/templates/scaffold-dashboard.ts',
    'packages/cli/src/templates/scaffold-i18n.ts',
    'packages/cli/src/templates/shapes/content.ts',
    'packages/i18n/catalogs/en.json',
    'packages/i18n/catalogs/es.json',
  ].map((template) => ({ template, since: '33.4.0', none: UNUSED_SLICE_UI_WHY })),
  ...[
    'packages/cli/src/templates/sign-in-action-tests.ts',
    'packages/cli/src/templates/sign-in-password.ts',
    'packages/cli/src/templates/sign-in-seed.ts',
  ].map((template) => ({ template, since: '33.4.0', none: SIGN_IN_SEED_WHY })),
  ...[
    'AGENTS.md',
    'CLAUDE.md',
    'guards/shipped.json',
    'packages/cli/src/templates/scaffold-docs.ts',
    'packages/cli/src/templates/scaffold-guards.ts',
    'x.verify.json',
  ].map((template) => ({ template, since: '33.4.0', none: FROZEN_CLOCK_WHY })),
  ...['.github/workflows/ci.yml', 'packages/cli/src/templates/github/ci-scope.ts'].map(
    (template) => ({ template, since: '33.4.0', none: CONTRACT_FETCH_WHY }),
  ),
  ...[
    'apps/web/site/page.tsx',
    'packages/cli/src/templates/route.ts',
    'packages/cli/src/templates/scaffold-site.ts',
    'packages/cli/src/templates/shapes/content-site.ts',
  ].map((template) => ({ template, since: '33.4.0', none: OFFLINE_RUNTIME_WHY })),
  ...['apps/web/app/posts/page.e2e.test.ts', 'packages/cli/src/templates/route-e2e.ts'].map(
    (template) => ({ template, since: '33.4.0', none: OFFLINE_TEST_WHY }),
  ),
  ...[
    'apps/web/app/post/live/post-list.live.test.ts',
    'packages/cli/src/templates/query-tests.ts',
    'packages/cli/src/templates/query.ts',
  ].map((template) => ({ template, since: '33.4.0', none: PATCH_COMMENT_WHY })),
];
