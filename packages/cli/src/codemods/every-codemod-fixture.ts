// One app per codemod that the codemod changes: what `every-codemod.test.ts` runs the whole list
// over. Each is the smallest text its codemod rewrites, or a template with that codemod's own edits
// run backwards. A codemod with no row fails that test by name.

import type { Runner } from '../exec';
import { SHIPPED_GUARD_CONFIG } from '../guards-built-in';
import { CI_WORKFLOW_PATH } from '../templates/github/ci.yml';
import { DEPENDABOT_PATH } from '../templates/github/dependabot.yml';
import { names } from '../templates/naming';
import { shippedGuardSource } from '../templates/scaffold-guards';
import { DEPLOY_ALERTS } from '../templates/scaffold-helm-alert-deploy';
import { helmMonitoringFiles } from '../templates/scaffold-helm-alerts';
import { MIGRATE_JOB_PATH } from '../templates/scaffold-helm-migrate';
import { TEST_ENV_PATH, testServicesFiles } from '../templates/scaffold-test-services';
import { offlineE2eFiles, WRITE_E2E } from '../templates/shapes/offline-e2e';
import { AUTHENTICATOR_EDITS } from './authenticator-session-refusal';
import { ALARM_REPO_EDIT } from './ci-alarm-repo';
import { FROZEN_SETUP_EDIT } from './ci-frozen-install';
import type { Codemod } from './codemod';
import { composeDevName, DEV_COMPOSE_PATH } from './compose-dev-name';
import { FROZEN_DEV_COMPOSE_SHOP } from './compose-dev-name-frozen-fixture';
import { DOCS_ENV_GUARD_EDITS } from './docs-env-guard';
import { MANY_AGENTS_ROW } from './docs-many-agents';
import { FORMAT_HOOK_EDITS } from './format-edited-hook';
import { RULES_FILE } from './helm-alerts-deploy';
import { MIGRATE_JOB_31_28_LINES } from './migrate-job-stock';
import { before314 } from './scaffold-prose-fixture';

type Files = Readonly<Record<string, string>>;

const lines = (...text: readonly string[]): string => `${text.join('\n')}\n`;
const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
/** What a list of snippet edits was made from, a blank line between two so none touch. */
const older = (edits: readonly { readonly from: string }[]): string =>
  `${edits.map((edit) => edit.from).join('\n\n')}\n`;

const FLOOR = 'x.verify.json';
const BRIEF = 'CLAUDE.md';
const CHART = { 'docker/helm/Chart.yaml': 'apiVersion: v2\nname: shop\n' };
const PACKAGE = { 'package.json': json({ name: 'shop' }) };
const BIOME = { 'biome.json': json({ formatter: { indentStyle: 'space', lineWidth: 100 } }) };
const SITE = { 'apps/web/site/page.tsx': 'export const page = 1;\n' };
const PAGE = 'apps/web/app/x/x.tsx';
const SOLID = "import { createEffect, createSignal, onCleanup } from 'solid-js';\n\n";

const rules = (dropped: (text: string) => string): Files => ({
  ...CHART,
  [RULES_FILE]: dropped(
    String(helmMonitoringFiles(names('shop')).find((file) => file.path === RULES_FILE)?.contents),
  )
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('description:'))
    .join('\n'),
});
const withoutDeployAlerts = (text: string): string => {
  let out = text;
  for (const { alert } of DEPLOY_ALERTS) {
    const start = out.indexOf(`        {{- $r := index $rules "${alert}"`);
    const last = '        {{- end }}\n';
    out = out.slice(0, start) + out.slice(out.indexOf(last, start) + last.length);
  }
  return out;
};

/** The old fixed-port env file: the codemod knows the app by its header, the ports by their lines. */
const oldTestEnv = (): Files => {
  const files = testServicesFiles(names('shop'));
  const env = String(files.find((file) => file.path === TEST_ENV_PATH)?.contents);
  const ports = ['55432', '56379', '54222', '59000'];
  const old: Record<string, string> = {};
  for (const { path, contents } of files) {
    let text = String(contents).replace(
      "Ports are this app's own (its name picks\n# them), above the dev stack's, so both stacks — and two apps — run at once.",
      "Ports are the dev stack's plus 50000, so both run.",
    );
    const own = /:(\d+)\/postgres\n.*:(\d+)\n.*:(\d+)\n.*:(\d+)\//.exec(env) ?? [];
    ports.forEach((port, index) => {
      text = text.replaceAll(`127.0.0.1:${own[index + 1] ?? ''}`, `127.0.0.1:${port}`);
    });
    old[path] = text;
  }
  return old;
};

const offlineSuite = (): string =>
  String(
    offlineE2eFiles({ kebab: 'app' } as never).find((one) => one.path === WRITE_E2E)?.contents,
  ).replace(
    /\n {8}return true;\n {6}\}\);\n {6}\/\/ The click in a turn[^\n]*\n[^\n]*\n {6}await page\.evaluate\(\(\) => \{\n/,
    '\n',
  );

const forkedGuard = (): string =>
  (shippedGuardSource('motion-adapter') ?? '').replace(
    /\n( *)for \(const match of [^;\n]*\.matchAll\([^\n]*\{\n/,
    (loop, pad: string) =>
      `${loop}${pad}  if (file.path === 'packages/r/src/scene.ts') continue;\n`,
  );

/** The 31.4 scaffold, which the prose and config codemods up to 31.40 carry between them. */
const SCAFFOLD_31_4 = [
  'define-error-leaf',
  'biome-no-default-export',
  'docs-island-rows',
  'theme-toggle-mount-over',
  'docs-ci-parts',
  'helm-alerts-objective',
  'agents-dev-mcp',
  'docs-gate-prose',
  'metrics-probe-healthz',
  'bunfig-island-coverage',
  'ci-e2e-browser',
  'docs-test-services',
  'docs-shipped-guards',
  'ci-services-env',
  'merge-drivers',
] as const;

const OWN: Readonly<Record<string, () => Files>> = {
  'chart-dashboard': () => ({ ...CHART, 'docker/helm/values.yaml': 'replicaCount: 1\n' }),
  'authenticator-session-refusal': () =>
    Object.fromEntries(
      Object.entries(AUTHENTICATOR_EDITS.scaffold).map(([path, edits]) => [
        path,
        `// sessionAuthenticator\n${older(edits)}`,
      ]),
    ),
  'test-ports': oldTestEnv,
  'test-suites': () => ({ 'packages/db/src/index.ts': 'export {};\n', ...SITE }),
  'verify-floor-skips': () => ({ [FLOOR]: json({ steps: ['typecheck'] }), ...SITE }),
  'format-edited-hook': () => ({
    '.claude/settings.json': older(FORMAT_HOOK_EDITS['.claude/settings.json']),
  }),
  'repro-gitignore': () => ({ '.gitignore': 'node_modules/\n.x/\n' }),
  'solid-floor': () => ({ 'package.json': json({ dependencies: { 'solid-js': '1.9.9' } }) }),
  'vendored-guards': () => ({
    'guards/raw-fetch.ts': (shippedGuardSource('raw-fetch') ?? '').replace(
      "const CODE = 'X_RAW_FETCH';",
      "const CODE = 'X_VENDOR_CALL';",
    ),
    [FLOOR]: json({ steps: [], guardBaseline: { 'raw-fetch': 2 } }),
  }),
  'verify-floor-steps': () => ({ [FLOOR]: json({ steps: ['typecheck'] }), ...SITE }),
  'helm-alerts-deploy': () => rules(withoutDeployAlerts),
  'migrate-job-ordered': () => ({
    ...CHART,
    [MIGRATE_JOB_PATH]: lines(
      ...MIGRATE_JOB_31_28_LINES.map((line) => line.replaceAll('<APP>', 'shop')),
    ),
    'docker/helm/values.yaml': lines(
      'migrate:',
      '  enabled: true',
      '  backoffLimit: 1',
      '  resources: {}',
    ),
  }),
  'docs-env-guard': () => ({ [BRIEF]: older(DOCS_ENV_GUARD_EDITS) }),
  'test-services': () => ({ ...PACKAGE, 'packages/db/src/index.ts': 'export {};\n' }),
  'ci-pinned-actions': () => ({
    '.github/workflows/image.yml': lines(
      'jobs:',
      '  image:',
      '    steps:',
      '      - uses: actions/checkout@v7',
    ),
  }),
  'ci-artifact-retention': () => ({
    [CI_WORKFLOW_PATH]: lines(
      '      - uses: actions/upload-artifact@v7',
      '        with:',
      '          name: verify-part-$' + '{{ matrix.part }}',
      '          path: parts/a.json',
      '          if-no-files-found: error',
    ),
  }),
  'ci-weekly-schedule': () => ({
    [CI_WORKFLOW_PATH]: [
      '# The gate for shop: one job per part.\non:\n  push:\n  pull_request:\n',
      'concurrency:\n  group: ci-$',
      "{{ github.ref == format('refs/heads/{0}', github.event.repository.default_branch) && github.sha || github.ref }}\n",
      "    if: github.event_name == 'push' || github.event.pull_request.head.repo.full_name != github.repository\n",
      '      - run: bun run verify merge "$RUNNER_TEMP"/parts/*.json\n',
    ].join(''),
  }),
  'e2e-suite-floor': () => ({
    [FLOOR]: json({ steps: ['e2e'], skip: {} }),
    'apps/web/app/posts/[id]/page.tsx': 'export {};\n',
  }),
  'docs-many-agents': () => ({
    [BRIEF]: '| A | b | c |\n| One way | generators, not hand-rolled files: `x` | review |\n',
  }),
  'docs-worker-commands': () => ({ [BRIEF]: `| A | b | c |\n${MANY_AGENTS_ROW}\n` }),
  'agent-kit': () => ({
    ...PACKAGE,
    '.claude/commands/verify.md': 'my own steps\nin two lines\n',
    '.claude/agents/web.md': '---\nname: web\n---\nmine\n',
  }),
  'agents-md-budget': () => ({ [FLOOR]: json({ steps: [] }) }),
  'agents-md-budget-promoted': () => ({ [FLOOR]: json({ steps: [], agentsMdMaxBytes: 13_120 }) }),
  'docs-visual-quality': () => ({ [BRIEF]: '# app\n\n## Agent tools\n\nnone\n' }),
  'settings-kit-allow': () => ({
    '.claude/settings.json': json({ permissions: { allow: ['Bash(bun test:*)'] } }),
  }),
  'agent-worktrees-gitignore': () => ({ '.gitignore': 'node_modules/\n.x/\n' }),
  'helm-alerts-descriptions': () => rules((text) => text),
  'all-bounded': () => ({
    ...BIOME,
    'packages/a/src/r.ts': lines(
      "import { db } from '@app/db';",
      '// one page of posts',
      'export function list() {',
      '  return db.posts',
      "    .orderBy({ a: 'desc' })",
      '    .all();',
      '}',
    ),
  }),
  'filtered-write-chain': () => ({
    ...BIOME,
    'packages/a/src/w.ts': lines(
      "import { db } from '@app/db';",
      '',
      'export const rename = (id: string) =>',
      "  db.posts.updateWhere({ id }, { title: 'x' }); // one row",
    ),
  }),
  'motion-guards-error': () => ({
    [SHIPPED_GUARD_CONFIG]: json({ severity: { 'motion-adapter': 'warning' } }),
  }),
  'on-mount': () => ({
    ...BIOME,
    [PAGE]: "import { onMount } from 'solid-js';\n\nonMount(() => {\n  // once\n  go();\n});\n",
  }),
  'repo-unbounded-error': () => ({
    [SHIPPED_GUARD_CONFIG]: json({ severity: { 'repo-unbounded': 'warning' } }),
  }),
  'solid-2-attribute-case': () => ({
    [PAGE]: 'export const A = () => (\n  <input tabIndex={0} />\n);\n',
  }),
  'solid-2-budgets': () => ({
    'apps/web/app/posts/page.tsx': lines(
      'export const config = defineRoute({',
      '  // measured: 64,167 B (`x build --target static`, Bun 1.4.4) — the form island and the',
      "  // `visible` runtime. why: the form is Solid, @ultimat3/ui's Form/Input/Button and the transport.",
      '  // A raise states its own measured bytes and why here, in the same diff (`X_BUDGET_EXCEEDED`).',
      "  budget: { js: '66kb' },",
      '});',
    ),
    'apps/web/app/posts/page.test.ts': "expect(page.config.budget.js).toBe('66kb');\n",
  }),
  'solid-2-effect-split': () => ({
    ...BIOME,
    [PAGE]: `${SOLID}export function S(props) {\n${[
      '  createEffect(() => {',
      '    const q = props.query;',
      '    const id = setTimeout(() => {',
      '      // the reading pause',
      '      go(q);',
      '    }, 300);',
      '    onCleanup(() => clearTimeout(id));',
      '  });',
    ].join('\n')}\n}\n`,
  }),
  'solid-2-imports': () => ({
    [PAGE]:
      "import type { Component, JSX } from 'solid-js';\nimport { render } from 'solid-js/web';\n",
  }),
  'solid-2-offline-e2e': () => ({ [WRITE_E2E]: offlineSuite() }),
  'solid-2-pins': () => ({ 'package.json': json({ dependencies: { 'solid-js': '1.9.18' } }) }),
  'solid-2-runtime-owner': () => ({
    [PAGE]: lines(
      "import { createRoot, createSignal } from 'solid-js';",
      '',
      'export function mount(): void {',
      '  setSolidRuntime({ createRoot, createSignal });',
      '}',
    ),
  }),
  'testing-kits-out-of-app': () => ({
    'apps/web/app/board/testing/board.fixture.ts': 'export const board = 1;\nexport {};\n',
    'apps/web/app/board/board.test.ts':
      "import { board } from './testing/board.fixture';\nboard;\n",
  }),
  'compose-dev-name': () => ({ ...PACKAGE, [DEV_COMPOSE_PATH]: FROZEN_DEV_COMPOSE_SHOP }),
  'docs-shipped-guards-promoted': () => ({
    [BRIEF]: lines(
      '| Rule | Detail | Refused by |',
      '|---|---|---|',
      '| Island mounts | m | `island-mount-clears` |',
      '| Size | one file, one job — 500 lines of reviewable logic, and split past it | `X_FILE_TOO_LONG` |',
    ),
  }),
  'guard-fork-converge': () => ({
    [SHIPPED_GUARD_CONFIG]: json({ severity: { 'motion-adapter': 'off' } }),
    'guards/app-motion-adapter.ts': forkedGuard(),
    'packages/r/src/scene.ts': 'export const scene = 1;\n',
    [FLOOR]: json({ steps: [], guardBaseline: { 'app-motion-adapter': 1 } }),
  }),
  'verify-floor-roadmap': () => ({ [FLOOR]: json({ steps: [], skip: { roadmap: 'none' } }) }),
  'dependabot-group': () => ({
    [DEPENDABOT_PATH]: lines(
      'version: 2',
      'updates:',
      '  - package-ecosystem: bun',
      '    directory: /',
      '    schedule:',
      '      interval: weekly',
    ),
  }),
  'runtime-pin': () => ({
    '.bun-version': '1.4.4\n',
    'package.json': '{\n  "engines": { "bun": ">=1.4.4" }\n}\n',
  }),
};

const SINCE_33_2: Readonly<Record<string, () => Files>> = {
  'advisory-overrides': () => ({
    'package.json': json({ devDependencies: { '@ultimat3/cli': '33.1.3' }, private: true }),
  }),
  'ci-alarm-repo': () => ({ [CI_WORKFLOW_PATH]: `alarm:\n${ALARM_REPO_EDIT.from}` }),
  'ci-dead-plan': () => ({
    [CI_WORKFLOW_PATH]: `jobs:\n  verify:\n    if: \${{ !cancelled() && needs.plan.result == 'success' }}\n    steps:\n      - run: bun run verify merge parts/*.json\n`,
  }),
  'dev-session-secret': () => ({
    '.env.development': 'PORT=3000\nSESSION_SECRET=dev-only-not-a-real-secret\n',
  }),
  'ci-frozen-install': () => ({
    'bin/setup.ts': `const root = 1;\n${FROZEN_SETUP_EDIT.from}`,
    [CI_WORKFLOW_PATH]: '    steps:\n      - run: bun install\n      - run: bun run verify\n',
  }),
  'dockerignore-tests': () => ({ 'docker/Dockerfile.dockerignore': '**/.env\nnode_modules\n' }),
};

/** The app codemod `id` changes; undefined when nobody gave it one. */
export const appFor = (id: string): Files | undefined => {
  if (SCAFFOLD_31_4.some((one) => one === id)) return before314();
  const app = [OWN, SINCE_33_2].find((apps) => Object.hasOwn(apps, id));
  return app?.[id]?.();
};

/** docker that holds nothing: `compose-dev-name` asks it before renaming a stack. */
const noDocker: Runner = async (command) => ({
  command,
  code: 0,
  ok: true,
  stdout: '',
  stderr: '',
  durationMs: 1,
});

/** The codemod as the list holds it, off the machine's own docker. */
export const offline = (codemod: Codemod): Codemod =>
  codemod.id === 'compose-dev-name' ? composeDevName(noDocker) : codemod;
