// A codemod that leaves a file without its change names the file and why: "nothing changed" with
// nothing listed reads as "nothing owed", and one app shipped 152 test files in its image on that
// word. One row per way an app wrote the same thing itself; below them, the copies that owe nothing.

import { describe, expect, test } from 'bun:test';
import { API_INDEX } from '../app-root';
import { SHIPPED_GUARD_CONFIG } from '../guards-built-in';
import { ROLES_FILE } from '../permission-grants';
import { CI_WORKFLOW_PATH } from '../templates/github/ci.yml';
import { ALARM_ISSUE_TITLE } from '../templates/github/ci-schedule';
import { HANDLE_FILE } from '../templates/scaffold-db-client';
import { MIGRATE_JOB_PATH } from '../templates/scaffold-helm-migrate';
import { TEST_COMPOSE_PATH, TEST_ENV_PATH } from '../templates/scaffold-test-services';
import { memoryCodemodApp } from './codemod';
import { offline } from './every-codemod-fixture';
import { CODEMODS } from './index';

type Files = Readonly<Record<string, string>>;

const lines = (...text: readonly string[]): string => `${text.join('\n')}\n`;
const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
const CLI = { devDependencies: { '@ultimat3/cli': '33.1.0' } };
const TOGGLE = 'apps/web/shared/theme-toggle.island.tsx';
const AUTHENTICATOR = 'apps/web/app/auth/authenticator.ts';
const ENV = '.env.development';
const RULES = 'docker/helm/templates/alert-rules.yaml';
const CHART = 'docker/helm/Chart.yaml';
const DOTTED = { [CHART]: 'apiVersion: v2\nname: shop.web\n' };
const WEB_AGENT = '.claude/agents/web.md';
const DB_HOST = 'packages/db/src/index.ts';

const run = async (id: string, files: Files) => {
  const codemod = CODEMODS.find((one) => one.id === id);
  if (codemod === undefined) return expect.unreachable(`no codemod ${id}`);
  const app = memoryCodemodApp({ ...files });
  return { ...(await offline(codemod).run(app)), after: { ...app.files } };
};

const verdict = (...job: readonly string[]): string =>
  lines('jobs:', '  verify:', ...job, '    steps:', '      - run: bun run verify merge parts/*');
const upload = (...block: readonly string[]): string =>
  lines('      - uses: actions/upload-artifact@v7', '        with:', ...block);
const SCHEDULED = lines('on:', '  push:', '  schedule:', "    - cron: '1 2 * * *'", 'jobs: {}');
const parse5 = (value: unknown): Files => ({ 'package.json': json({ ...CLI, ...Object(value) }) });

/** What an app wrote its own way, the file named for it, and words the reason must hold. */
const LEFT: readonly (readonly [string, string, Files, string, string])[] = [
  [
    'advisory-overrides',
    'an override below the floor',
    parse5({ overrides: { parse5: '7.2.0' } }),
    'package.json',
    '7.2.0',
  ],
  [
    'advisory-overrides',
    'the package above it pinned whole',
    parse5({ overrides: { '@solidjs/babel-plugin': '2.0.5' } }),
    'package.json',
    '@solidjs/babel-plugin 2.0.5',
  ],
  [
    'agents-dev-mcp',
    'a tools: line of the app’s own',
    { 'package.json': json({ name: 'shop' }), [WEB_AGENT]: '---\ntools: Read, Grep\n---\n' },
    WEB_AGENT,
    'tools: Read',
  ],
  [
    'agents-dev-mcp',
    'a package.json that names no server',
    { 'package.json': json({ name: '@shop/root' }), [WEB_AGENT]: '---\ntools: Read\n---\n' },
    'package.json',
    'mcp__<app>__*',
  ],
  [
    'authenticator-session-refusal',
    'an authenticator under another name',
    { [AUTHENTICATOR]: 'export const mine = (token: string) => authenticate(auth, token);\n' },
    AUTHENTICATOR,
    'by hand',
  ],
  [
    'biome-no-default-export',
    'a biome.json laid out another way',
    { 'biome.json': json({ linter: { rules: { style: { useImportType: 'error' } } } }) },
    'biome.json',
    'by hand',
  ],
  [
    'bunfig-island-coverage',
    'the ignore with its comment gone',
    { 'bunfig.toml': '[test]\ncoveragePathIgnorePatterns = ["**/*.mjs"]\n' },
    'bunfig.toml',
    'coveragePathIgnorePatterns',
  ],
  [
    'ci-artifact-retention',
    'an upload named another way',
    {
      [CI_WORKFLOW_PATH]: upload(
        '          name: verify-part-$' + '{{ matrix.name }}',
        '          path: a.json',
      ),
    },
    CI_WORKFLOW_PATH,
    'retention-days: 1',
  ],
  [
    'ci-dead-plan',
    'a verdict job with no condition',
    { [CI_WORKFLOW_PATH]: verdict('    needs: [plan, gate]') },
    CI_WORKFLOW_PATH,
    'skipped',
  ],
  [
    'ci-dead-plan',
    'a plan job under another name',
    {
      [CI_WORKFLOW_PATH]: verdict(
        '    needs: cut',
        '    if: $' + "{{ always() && needs.cut.result=='success' }}",
      ),
    },
    CI_WORKFLOW_PATH,
    'skipped',
  ],
  [
    'ci-dead-plan',
    'a condition over two lines',
    { [CI_WORKFLOW_PATH]: verdict('    needs: plan', '    if: >-', '      github.ref != 1') },
    CI_WORKFLOW_PATH,
    'skipped',
  ],
  [
    'ci-dead-plan',
    'a workflow indented by four',
    {
      [CI_WORKFLOW_PATH]: 'jobs:\n    verify:\n        steps:\n            - run: x verify merge\n',
    },
    CI_WORKFLOW_PATH,
    'skipped',
  ],
  [
    'ci-frozen-install',
    'an install inside a longer command',
    { [CI_WORKFLOW_PATH]: '      - run: bun install && bun run build\n' },
    CI_WORKFLOW_PATH,
    'bun install && bun run build',
  ],
  [
    'ci-frozen-install',
    'an install in a block of lines',
    { [CI_WORKFLOW_PATH]: '      - run: |\n          bun i\n          bun run build\n' },
    CI_WORKFLOW_PATH,
    '--frozen-lockfile',
  ],
  [
    'ci-frozen-install',
    'a setup that shells out',
    { 'bin/setup.ts': "import { $ } from 'bun';\nawait $`bun install`;\n" },
    'bin/setup.ts',
    '--frozen-lockfile',
  ],
  [
    'ci-frozen-install',
    'a setup script in shell',
    { 'package.json': json({ scripts: { setup: 'bin/setup' } }), 'bin/setup': 'bun install\n' },
    'bin/setup',
    '--frozen-lockfile',
  ],
  [
    'ci-frozen-install',
    'a setup script under another path',
    {
      'package.json': json({ scripts: { setup: 'bun scripts/setup.ts' } }),
      'scripts/setup.ts': "// installs\nBun.spawnSync(['bun', 'install']);\n",
    },
    'scripts/setup.ts',
    '--frozen-lockfile',
  ],
  [
    'ci-weekly-schedule',
    'a schedule of the app’s own with nobody told',
    { [CI_WORKFLOW_PATH]: SCHEDULED },
    CI_WORKFLOW_PATH,
    'issue',
  ],
  [
    'define-error-leaf',
    'a rule in the app’s words that still names the barrel',
    { 'CLAUDE.md': 'Errors: `defineError` from `@ultimat3/core`, always.\n' },
    'CLAUDE.md',
    'by hand',
  ],
  ['dev-session-secret', 'a short one', { [ENV]: 'SESSION_SECRET=short\n' }, ENV, '32 characters'],
  ['docs-ci-parts', 'a reworded brief', { 'CLAUDE.md': '# mine\n' }, 'CLAUDE.md', 'by hand'],
  ['docs-env-guard', 'a reworded brief', { 'CLAUDE.md': '# mine\n' }, 'CLAUDE.md', 'by hand'],
  ['docs-gate-prose', 'a reworded brief', { 'CLAUDE.md': '# mine\n' }, 'CLAUDE.md', 'by hand'],
  ['docs-island-rows', 'a reworded brief', { 'CLAUDE.md': '# mine\n' }, 'CLAUDE.md', 'by hand'],
  ['docs-shipped-guards', 'a reworded brief', { 'CLAUDE.md': '# m\n' }, 'CLAUDE.md', 'by hand'],
  ['docs-env-guard', 'a brief in AGENTS.md', { 'AGENTS.md': '# mine\n' }, 'AGENTS.md', 'by hand'],
  [
    'docs-test-services',
    'a README that still starts the services by hand',
    { 'README.md': 'Run `docker compose -f docker/docker-compose.test.yml up -d` first.\n' },
    'README.md',
    'by hand',
  ],
  [
    'format-edited-hook',
    'a document that still runs bunx biome',
    { '.claude/agents/data.md': 'Then `bunx biome format .`.\n' },
    '.claude/agents/data.md',
    'by hand',
  ],
  ['helm-alerts-deploy', 'a dotted chart', { ...DOTTED, [RULES]: 'x: 1\n' }, CHART, RULES],
  ['helm-alerts-descriptions', 'a dotted chart', { ...DOTTED, [RULES]: 'x: 1\n' }, CHART, RULES],
  ['helm-alerts-objective', 'a dotted chart', { ...DOTTED, [RULES]: 'x: 1\n' }, CHART, RULES],
  [
    'migrate-job-ordered',
    'a dotted chart',
    { ...DOTTED, [MIGRATE_JOB_PATH]: 'kind: Job\n' },
    CHART,
    MIGRATE_JOB_PATH,
  ],
  [
    'migrate-job-ordered',
    'a README that still tells of an initContainer',
    { 'docker/README.md': 'On Kubernetes run `ROLE=migrate` in an `initContainer`.\n' },
    'docker/README.md',
    'by hand',
  ],
  [
    'merge-drivers',
    'an api built from an object held elsewhere',
    { [API_INDEX]: 'export const api = defineApi(everything);\n' },
    API_INDEX,
    'it holds no defineApi({',
  ],
  [
    'merge-drivers',
    'entities on one line',
    { [HANDLE_FILE]: 'const entities = { post, user };\n' },
    HANDLE_FILE,
    'its entries are all on one line',
  ],
  ...['motion-guards-error', 'repo-unbounded-error'].map(
    (id) =>
      [
        id,
        'a config that does not parse',
        { [SHIPPED_GUARD_CONFIG]: '{ "severity": ' },
        SHIPPED_GUARD_CONFIG,
        'does not parse',
      ] as const,
  ),
  [
    'repro-gitignore',
    'a later line that lets the bundles back in',
    { '.gitignore': 'repro/bundle-*.json\n!repro/bundle-*.json\n' },
    '.gitignore',
    '!repro/bundle-*.json',
  ],
  [
    'test-ports',
    'the fixed ports under another user name',
    { [TEST_ENV_PATH]: 'TEST_DATABASE_URL=postgres://ci:ci@127.0.0.1:55432/t\n' },
    TEST_ENV_PATH,
    '55432',
  ],
  [
    'test-ports',
    'the fixed ports and no env file',
    { [TEST_COMPOSE_PATH]: "    ports: ['127.0.0.1:55432:5432']\n" },
    TEST_COMPOSE_PATH,
    '55432',
  ],
  [
    'test-services',
    'a package.json with a scoped name',
    { 'package.json': json({ name: '@shop/root' }), [DB_HOST]: 'export {};\n' },
    'package.json',
    TEST_COMPOSE_PATH,
  ],
  [
    'theme-toggle-mount-over',
    'a mount that clears the shell another way',
    { [TOGGLE]: 'export function mount(el) {\n  el.replaceChildren();\n  return go(el);\n}\n' },
    TOGGLE,
    'by hand',
  ],
];

describe('unit · a codemod names what it leaves', () => {
  test.each(LEFT)('%s: %s', async (id, _shape, files, path, words) => {
    const { changed, skipped, after } = await run(id, files);
    const said = skipped.filter((one) => one.path === path);
    expect(said).toHaveLength(1);
    expect(`${said[0]?.reason}\n${said[0]?.diff ?? ''}`).toContain(words);
    expect(changed).not.toContain(path);
    expect(after[path]).toBe(files[path]);
  });
});

/** Copies in the app's own words that hold the change already, or have nothing it is about. */
const OWES_NOTHING: readonly (readonly [string, string, Files])[] = [
  ['advisory-overrides', 'a later release', parse5({ overrides: { parse5: '>=9.0.0' } })],
  [
    'agents-dev-mcp',
    'an agent with no tools: line, which may call every tool',
    { 'package.json': json({ name: '@shop/root' }), [WEB_AGENT]: '---\nname: web\n---\n' },
  ],
  [
    'agents-dev-mcp',
    'one tool of the server named by hand',
    { 'package.json': json({ name: 'shop' }), [WEB_AGENT]: '---\ntools: mcp__shop__schema\n---\n' },
  ],
  [
    'ci-artifact-retention',
    'a retention in a flow mapping, and a download',
    {
      [CI_WORKFLOW_PATH]: lines(
        '      - uses: actions/upload-artifact@v7',
        '        with: { name: verify-part-a, path: a.json, retention-days: 3 }',
        '      - uses: actions/download-artifact@v8',
        '        with: { pattern: verify-part-* }',
      ),
    },
  ],
  [
    'ci-dead-plan',
    'a verdict that needs no other job',
    { [CI_WORKFLOW_PATH]: verdict('    runs-on: ubuntu-latest') },
  ],
  [
    'ci-dead-plan',
    'a gate job whose comment names the merge',
    {
      [CI_WORKFLOW_PATH]: lines(
        'jobs:',
        '  gate:',
        '    needs: plan',
        '    # its document is what `verify merge` reads',
        '    steps: []',
      ),
    },
  ],
  [
    'ci-dead-plan',
    'a verdict that runs whatever the plan did',
    { [CI_WORKFLOW_PATH]: verdict('    needs: plan', '    if: $' + '{{ !cancelled() }}') },
  ],
  [
    'ci-frozen-install',
    'installs that write no lockfile, and a comment',
    {
      [CI_WORKFLOW_PATH]: lines(
        '      - run: bun install --production',
        '      - run: bun install -g sst',
        '      - run: bun ci',
        '      # bun install, as a laptop does',
      ),
    },
  ],
  [
    'ci-weekly-schedule',
    'a schedule with an alarm',
    { [CI_WORKFLOW_PATH]: `${SCHEDULED}# ${ALARM_ISSUE_TITLE}\n` },
  ],
  [
    'define-error-leaf',
    'a rule that names the leaf',
    { 'CLAUDE.md': '`defineError` from `@ultimat3/core/page`; the rest from `@ultimat3/core`.\n' },
  ],
  ['docs-ci-parts', 'a README about something else', { 'README.md': '# mine\n' }],
  [
    'docs-env-guard',
    'the guard named in AGENTS.md',
    { 'CLAUDE.md': '@AGENTS.md\n', 'AGENTS.md': '| Env | mine | `undeclared-env` |\n' },
  ],
  ['helm-alerts-deploy', 'a dotted chart with no alert rules', DOTTED],
  [
    'merge-drivers',
    'an index that registers by being imported, and holds no list',
    { [API_INDEX]: "import { seedDemo } from '@app/db';\n\nawait seedDemo();\n" },
  ],
  [
    'merge-drivers',
    'entities a row each',
    { [HANDLE_FILE]: 'const entities = {\n  post,\n  user,\n};\n' },
  ],
  [
    'repro-gitignore',
    'a directory ignored whole, which nothing below it lifts',
    { '.gitignore': 'repro/\n!repro/bundle-*.json\n' },
  ],
  [
    'test-ports',
    'ports the app chose',
    { [TEST_ENV_PATH]: 'TEST_DATABASE_URL=postgres://ci:ci@127.0.0.1:6000/t\n' },
  ],
  [
    'test-services',
    'a stack of its own',
    {
      'package.json': json({ name: '@shop/root' }),
      [DB_HOST]: 'export {};\n',
      [TEST_COMPOSE_PATH]: 'services: {}\n',
      [TEST_ENV_PATH]: 'A=1\n',
    },
  ],
  [
    'theme-toggle-mount-over',
    'a mount that clears nothing',
    { [TOGGLE]: 'export function mount(el) {\n  return go(el);\n}\n' },
  ],
];

describe('unit · a copy that owes nothing is not listed', () => {
  test.each(OWES_NOTHING)('%s: %s', async (id, _shape, files) => {
    const { changed, skipped } = await run(id, files);
    expect(skipped.filter((one) => one.path in files)).toEqual([]);
    expect(changed.filter((path) => path in files)).toEqual([]);
  });
});

describe('unit · a list a merge cannot keep', () => {
  test('actions with two entries to a row stay as they are, named, beside the lists it adds', async () => {
    const actions = '  actions: [\n    a, b,\n  ],\n';
    const source = `export const api = defineApi({\n${actions}});\n`;
    const { changed, skipped, after } = await run('merge-drivers', { [API_INDEX]: source });
    expect(changed).toContain(API_INDEX);
    expect(after[API_INDEX]).toContain(actions);
    const said = skipped.filter((one) => one.path === API_INDEX);
    expect(said.map((one) => one.reason).join('\n')).toContain('its actions list');
  });

  test('roles: each list left on one line is counted, and the rest are restated', async () => {
    const source = lines(
      "export const permissions = definePermissions(['post:read']);",
      'export const roles = defineRoles({',
      "  member: { grants: ['post:read' /* own */] },",
      "  owner: { grants: ['post:read'] },",
      '});',
    );
    const { changed, skipped, after } = await run('merge-drivers', { [ROLES_FILE]: source });
    expect(changed).toContain(ROLES_FILE);
    expect(after[ROLES_FILE]).toContain('/* own */');
    const said = skipped.filter((one) => one.path === ROLES_FILE);
    expect(said.map((one) => one.reason).join('\n')).toContain('1 list');
  });
});
