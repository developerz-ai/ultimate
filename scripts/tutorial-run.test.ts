// `tutorial-run.ts` over a fixture page and a scripted shell: what runs, what is held, where the
// run stops — then the committed tutorials, read as steps (running them is the workflow's job).

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises'; // why: Bun has no mkdtemp and no recursive remove.
import { tmpdir } from 'node:os'; // why: Bun exposes no tmpdir().
import { join } from 'node:path'; // why: Bun ships no path-join primitive.
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';
import { tutorialSteps, unnamedFences } from './lib/tutorial-steps';
import type { Execute, StepRun } from './tutorial-run';
import {
  divergence,
  editFile,
  fromCheckout,
  runTutorials,
  shellExecute,
  stopTestServices,
  TUTORIALS,
  tutorialResult,
} from './tutorial-run';

// Reads the real tree, so it runs on the repo-scan backstop — see `REPO_SCAN_TIMEOUT_MS`.
setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

const PAGE = {
  path: 'wiki/T.md',
  text: [
    '```bash',
    'cd app',
    '```',
    '',
    '<!-- no-run: serves until stopped -->',
    '```bash',
    'bunx x dev',
    '```',
    '',
    '```bash',
    'bunx x verify',
    '```',
    '',
    '```text',
    '  ✓ unit',
    '✓ 19 of 20 steps passed in …ms',
    '```',
    '',
    '```bash',
    'bunx x routes',
    '```',
  ].join('\n'),
};

/** A shell that answers each command from a table, and records what it was asked, where. */
const scripted = (answers: Readonly<Record<string, Partial<StepRun>>>) => {
  const asked: string[] = [];
  const execute: Execute = async (command, cwd) => {
    asked.push(`${cwd}$ ${command}`);
    return { code: 0, output: '', cwd, ...answers[command] };
  };
  return { asked, execute };
};

describe('runTutorials', () => {
  test('runs every unmarked fence in order, carrying the directory, and passes a matching run', async () => {
    const shell = scripted({
      'cd app': { cwd: '/s/app' },
      'bunx x verify': { output: '  ✓ unit\n✓ 19 of 20 steps passed in 6911ms' },
    });
    const outcome = await runTutorials([PAGE], shell.execute, '/s');
    expect(outcome.findings).toEqual([]);
    expect(shell.asked).toEqual(['/s$ cd app', '/s/app$ bunx x verify', '/s/app$ bunx x routes']);
    expect(outcome.skipped).toEqual(['wiki/T.md:6 (serves until stopped)']);
  });

  test('a summary the run did not print is X_DOC_TUTORIAL_DIVERGED, and the run stops there', async () => {
    const shell = scripted({ 'bunx x verify': { output: '✗ 1 of 20 steps failed in 9ms' } });
    const outcome = await runTutorials([PAGE], shell.execute, '/s');
    expect(outcome.findings.map((one) => `${one.code} ${one.at}`)).toEqual([
      'X_DOC_TUTORIAL_DIVERGED wiki/T.md:10',
    ]);
    expect(outcome.findings[0]?.cause).toContain('✗ 1 of 20 steps failed in 9ms');
    expect(outcome.findings[0]?.fix).toStartWith('bun run scripts/tutorial-run.ts --json');
    expect(shell.asked).toHaveLength(2);
  });

  test('a failing exit diverges unless the page shows the step failing', async () => {
    const step = tutorialSteps('wiki/T.md', '```bash\nx verify\n```\n```text\n✗ budgets\n```')[0];
    if (step === undefined) return expect.unreachable('the fixture has one bash fence');
    expect(divergence(step, { code: 1, output: '✗ budgets', cwd: '/' })).toBeUndefined();
    const plain = tutorialSteps('wiki/T.md', '```bash\nx routes\n```')[0];
    if (plain === undefined) return expect.unreachable('the fixture has one bash fence');
    expect(divergence(plain, { code: 2, output: 'boom', cwd: '/' })).toContain('exited 2');
  });

  test('a gate that went red is told by its red steps and their first cause, not by its last lines', () => {
    const page = '```bash\nbun run verify\n```\n```text\n✓ 20 of 21 steps passed in …ms\n```';
    const step = tutorialSteps('wiki/T.md', page)[0];
    if (step === undefined) return expect.unreachable('the fixture has one bash fence');
    const output =
      '✗ e2e 9.1s\n    cause: no browser\n✓ policy 0.0s\n✓ manifest 0.6s\n✗ 1 of 21 steps failed';
    expect(divergence(step, { code: 1, output, cwd: '/' })).toEndWith(
      'ended with 1 and printed ✗ e2e 9.1s | ✗ 1 of 21 steps failed, its first cause: no browser',
    );
    // An empty cause is none: what stands on the next line is another step's.
    const empty = '✗ e2e 9.1s\n    cause:   \n✓ policy 0.0s';
    expect(divergence(step, { code: 1, output: empty, cwd: '/' })).toEndWith('printed ✗ e2e 9.1s');
    expect(divergence(step, { code: 0, output: '✓ a\n✓ b', cwd: '/' })).toEndWith(
      'printed ✓ a | ✓ b',
    );
  });

  // The gate's own last line goes to stdout and its steps to stderr, which is read after it: the last
  // three lines were steps that passed, and nobody could tell what had been different.
  test('the line that came in place of the one the page shows is named, wherever it stands', () => {
    const told = (shown: readonly string[], ...output: readonly string[]) => {
      const page = ['```bash', 'bun run verify', '```', '```text', ...shown, '```'].join('\n');
      const step = tutorialSteps('wiki/T.md', page)[0];
      if (step === undefined) return expect.unreachable('the fixture has one bash fence');
      const last = ['✓ seo 0.1s', '✓ policy 0.1s', '✓ manifest 0.5s'];
      return divergence(step, { code: 0, output: [...output, ...last].join('\n'), cwd: '/' });
    };
    const shown = '✓ 20 of 21 steps passed in …ms';
    const warned = '✓ 20 of 21 steps passed in 84ms — with 1 warning(s): live';
    expect(told([shown], warned)).toEndWith(`printed ${warned}`);
    const fewer = '✓ 19 of 21 steps passed in 84ms — 2 skipped: e2e, roadmap';
    // Three of its words, and before it.
    expect(told([shown], '✓ 3 steps passed', fewer)).toEndWith(`printed ${fewer}`);
    const tail = 'printed ✓ seo 0.1s | ✓ policy 0.1s | ✓ manifest 0.5s';
    expect(told([shown], '✓ steps written')).toEndWith(tail);
    // A word is one word however often it comes.
    expect(told(['✓ steps passed'], '✓ steps steps')).toEndWith(tail);
    // The line the page shows as well is not the one that came in the other's place.
    const other = '✓ 18 of 21 steps passed in 84ms';
    expect(
      told([shown, '✓ 19 of 21 steps passed in …ms'], '✓ 20 of 21 steps passed in 9ms', other),
    ).toEndWith(`printed ${other}`);
  });

  test('a credential the run printed is in no part of what is said about it', () => {
    const URL = 'postgres://app:hunter2-x@db/app';
    const fence = '```bash\nx db status\n```\n';
    const told = (page: string, code: number, output: string) => {
      const step = tutorialSteps('wiki/T.md', `${fence}${page}`)[0];
      if (step === undefined) return expect.unreachable('the fixture has one bash fence');
      return divergence(step, { code, output, cwd: '/' });
    };
    const summary = '```text\n✓ 3 migrations\n```';
    const cut = 'postgres://app:[redacted]@db/app';
    expect(told(summary, 1, `✗ no answer from ${URL}\n    cause: ${URL} is down`)).toEndWith(
      `printed ✗ no answer from ${cut}, its first cause: ${cut} is down`,
    );
    expect(told(summary, 0, `✓ up at ${URL}`)).toEndWith(`printed ✓ up at ${cut}`);
    expect(told('```json\n{"id":"…"}\n```', 0, `{"at":"${URL}"}`)).toEndWith(
      `it answered {"at":"${cut}"}`,
    );
    // The value opens above the lines that are kept, where nothing says that they are one.
    const key = ['-----BEGIN PRIVATE KEY-----', 'hunter2-a', 'hunter2-b', 'hunter2-c'].join('\n');
    const tail = told('', 2, key);
    expect(tail).toContain('it exited 2');
    expect(tail).not.toContain('hunter2');
    // The page's own words too, where the run said something else, and the command it was told of.
    for (const why of [
      told(`\`\`\`text\n✓ up at ${URL}\n\`\`\``, 0, '✓ down'),
      told(`\`\`\`json\n{"at":"${URL}"}\n\`\`\``, 0, '{}'),
    ]) {
      expect(why).toContain(cut);
      expect(why).not.toContain('hunter2');
    }
    // What the page shows is compared with what was printed, not with what may be shown of it.
    expect(told(`\`\`\`text\n✓ up at ${URL}\n\`\`\``, 0, `✓ up at ${URL}`)).toBeUndefined();
  });

  // The finding quotes the command itself, beside what `divergence` says of the run.
  test('a command that carries a credential is told without it', async () => {
    const command = 'DATABASE_URL=postgres://app:hunter2-x@db/app bunx x db status';
    const page = { path: 'wiki/T.md', text: `\`\`\`bash\n${command}\n\`\`\`\n` };
    const shell = scripted({ [command]: { code: 1, output: '✗ no answer' } });
    const { findings } = await runTutorials([page], shell.execute, '/s');
    expect(shell.asked).toEqual([`/s$ ${command}`]);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.cause).toStartWith('wiki/T.md:1 runs `DATABASE_URL=[redacted]');
    expect(findings[0]?.cause).toContain('and it exited 1');
    expect(JSON.stringify(findings)).not.toContain('hunter2');
  });

  test('an answer the page shows whole is held whole, its … spans aside', () => {
    const page = '```bash\ncurl a\n```\n```json\n{"id":"…","title":"Hello"}\n```';
    const step = tutorialSteps('wiki/T.md', page)[0];
    if (step === undefined) return expect.unreachable('the fixture has one bash fence');
    const answered = (output: string) => divergence(step, { code: 0, output, cwd: '/' });
    expect(answered('{"id":"01a2","title":"Hello"}\n')).toBeUndefined();
    // `curl` exits 0 on a 404: only the answer says the page is wrong.
    expect(answered('{"code":"X_ROUTE_NOT_FOUND"}')).toContain('X_ROUTE_NOT_FOUND');
    expect(answered('')).toContain('it answered nothing');
  });

  test('a call to a server that is restarting on a saved edit is asked again, never without one', async () => {
    const fence = (lang: string, body: string) => ['```' + lang, body, '```', ''].join('\n');
    const call = fence('bash', 'curl -s http://localhost:3000/a') + fence('json', '{"id":"…"}');
    const asked = async (text: string, answers: readonly string[]) => {
      let calls = 0;
      const execute = async (command: string, cwd: string): Promise<StepRun> => {
        if (!command.startsWith('curl')) return { code: 0, output: '', cwd };
        calls += 1;
        return { code: 0, output: answers[Math.min(calls, answers.length) - 1] ?? '', cwd };
      };
      const pages = [{ path: 'wiki/T.md', text }];
      return { findings: (await runTutorials(pages, execute, '/', 1)).findings.length, calls };
    };
    const served = fence('bash', 'bun run dev') + call;
    const late = ['', '{"code":"X_ROUTE_NOT_FOUND"}', '{"id":"01a2"}'];
    expect(await asked(served, late)).toEqual({ findings: 0, calls: 3 });
    expect(await asked(call, late)).toEqual({ findings: 1, calls: 1 });
    // Bounded: a server that never gives the page's answer is the finding.
    const never = await asked(served, ['{"code":"X_ROUTE_NOT_FOUND"}']);
    expect(never.findings).toBe(1);
    expect(never.calls).toBeGreaterThan(10);
  });

  test('a server a page starts is stopped once: before the next page, or where the run stops', async () => {
    const guide = {
      path: 'wiki/G.md',
      text: '```bash\ncd app && bun run dev\n```\n```bash\ncurl a\n```',
    };
    const shell = scripted({ 'cd app && bun run dev': { cwd: '/s/app' } });
    await runTutorials([guide, PAGE], shell.execute, '/s');
    expect(shell.asked.slice(0, 4)).toEqual([
      '/s$ cd app && bun run dev',
      '/s/app$ curl a',
      '/s/app$ bunx x stop',
      '/s/app$ cd app',
    ]);
    expect(shell.asked.filter((one) => one.endsWith('bunx x stop'))).toHaveLength(1);

    const broken = scripted({
      'cd app && bun run dev': { cwd: '/s/app' },
      'curl a': { code: 7, output: 'refused' },
    });
    await runTutorials([guide, PAGE], broken.execute, '/s');
    expect(broken.asked.at(-1)).toBe('/s/app$ bunx x stop');
  });

  test('no bash fence anywhere is a finding, never a green run over nothing', async () => {
    const outcome = await runTutorials(
      [{ path: 'wiki/T.md', text: '# none' }],
      scripted({}).execute,
      '/',
    );
    expect(outcome.findings.map((one) => one.code)).toEqual(['X_CORPUS_UNSCANNED']);
  });
});

describe('the scaffold comes from this checkout', () => {
  test('bunx create-ultimate is the local generator, then the overrides on the app it named', () => {
    const line = fromCheckout('cd $(mktemp -d)\nbunx create-ultimate myapp --no-example', '/repo');
    expect(line).toContain('bun "/repo/packages/create-ultimate/src/bin.ts" myapp --no-example');
    expect(line).toContain(
      'app="$PWD/myapp"; cd "/repo" && bun scripts/scaffold-smoke-overrides.ts "$app"',
    );
    expect(fromCheckout('bunx x verify', '/repo')).toBe('bunx x verify');
  });

  test('the real shell carries the directory a fence leaves, and reports a failing exit', async () => {
    const execute = shellExecute(repoRoot());
    const moved = await execute('cd scripts', repoRoot());
    expect(moved.code).toBe(0);
    expect(moved.cwd).toBe(`${repoRoot()}/scripts`);
    const failed = await execute('echo before\nfalse\necho after', repoRoot());
    expect(failed.code).toBe(1);
    expect(failed.output).toBe('before');
  });
});

describe('on disk', () => {
  let app = '';
  beforeAll(async () => {
    app = await mkdtemp(join(tmpdir(), 'tutorial-run-test-'));
  });
  afterAll(() => rm(app, { recursive: true, force: true }));

  const dev = (script: string) =>
    Bun.write(join(app, 'package.json'), JSON.stringify({ scripts: { dev: script } }));

  test('a diff fence edits the file it names, and a page naming another reader`s file is refused', async () => {
    await Bun.write(join(app, 'a.ts'), 'one\ntwo\n');
    const hunks = [{ from: ['two'], to: ['three'] }];
    expect((await editFile({ file: 'a.ts', hunks }, app)).code).toBe(0);
    expect(await Bun.file(join(app, 'a.ts')).text()).toBe('one\nthree\n');
    const again = await editFile({ file: 'a.ts', hunks }, app);
    expect([again.code, again.output]).toEqual([1, expect.stringContaining('first: two')]);
    const absent = await editFile({ file: 'shared/client.ts', hunks }, app);
    expect([absent.code, absent.output]).toEqual([1, 'the app has no shared/client.ts']);
    expect((await editFile({ file: '', hunks }, app)).code).toBe(1);
  });

  test('a diff fence with no @@ line edits nothing, and says so instead of passing', async () => {
    await Bun.write(join(app, 'b.ts'), 'old\n');
    const [step] = tutorialSteps('wiki/T.md', '```diff\n+++ b/b.ts\n-old\n+new\n```');
    if (step?.edit === undefined) return expect.unreachable('the fence is an edit');
    const ran = await editFile(step.edit, app);
    expect([ran.code, ran.output]).toEqual([1, expect.stringContaining('no @@ line')]);
    expect(await Bun.file(join(app, 'b.ts')).text()).toBe('old\n');
  });

  test('bun run dev returns when the server is ready, and leaves it running', async () => {
    // It writes the marker only once `go` is there, so no slow runner can be behind it. Bounded: a
    // failed assertion leaves no child waiting for good.
    await dev(
      "echo '✓ dev ready on http://localhost'; for i in $(seq 600); do [ -f go ] && touch outlived-the-fence && exit; sleep 0.05; done",
    );
    const served = await shellExecute(repoRoot())('bun run dev', app);
    expect([served.code, served.cwd]).toEqual([0, app]);
    expect(served.output).toContain('✓ dev ready on http://localhost');
    await Bun.write(join(app, 'go'), '');
    const late = Bun.file(join(app, 'outlived-the-fence'));
    // real-clock: a child process writes the file on its own time; nothing here can await it.
    for (let tries = 0; tries < 200 && !(await late.exists()); tries += 1) await Bun.sleep(50);
    expect(await late.exists()).toBe(true);
  });

  test('a server that dies before it is ready is a red step carrying its log', async () => {
    await dev("echo 'X_PORT_IN_USE' && exit 3");
    const died = await shellExecute(repoRoot())('bun run dev', app);
    expect(died.code).toBe(1);
    expect(died.output).toContain('X_PORT_IN_USE');
  });
});

describe('the committed pages', () => {
  test('are read as steps: each page has bash fences, and every no-run mark gives its reason', async () => {
    for (const path of TUTORIALS) {
      const steps = tutorialSteps(path, await Bun.file(`${repoRoot()}/${path}`).text());
      expect(steps.length).toBeGreaterThan(0);
      for (const step of steps)
        if (step.skip !== undefined) expect(step.skip.length).toBeGreaterThan(0);
    }
  });

  // A command in a fence with no language is one the run skips without saying so: Getting started's
  // first two commands were, and one of them named a program that is on no PATH.
  test('name the language of every fence, so none holds a command nothing runs', async () => {
    for (const path of TUTORIALS) {
      const unnamed = unnamedFences(await Bun.file(`${repoRoot()}/${path}`).text());
      expect(unnamed.map((line) => `${path}:${line}`)).toEqual([]);
    }
  });
});

describe('.github/workflows/tutorial-run.yml', () => {
  // On a pull request too since 2026-11-19: main-only, it went red on a green PR's merge (#1272).
  test('runs on a push to main and a PR touching a tutorial or a generator, never in ci', async () => {
    const text = await Bun.file(`${repoRoot()}/.github/workflows/tutorial-run.yml`).text();
    const doc = Bun.YAML.parse(text) as {
      readonly on: {
        readonly push?: {
          readonly branches?: readonly string[];
          readonly paths?: readonly string[];
        };
        readonly pull_request?: { readonly paths?: readonly string[] };
      };
      readonly jobs: Readonly<
        Record<string, { readonly steps: readonly { readonly run?: string }[] }>
      >;
    };
    expect(doc.on.push?.branches).toEqual(['main']);
    expect(doc.on.pull_request?.paths).toEqual(doc.on.push?.paths);
    expect(doc.on.push?.paths).toEqual(
      expect.arrayContaining([
        'wiki/Getting-Started.md',
        'wiki/Tutorial-0[1-4]*',
        'packages/cli/src/templates/**',
        'packages/cli/src/cmd-generate*',
        'packages/cli/src/cmd-db*',
        'packages/cli/src/db-*',
        'packages/cli/src/messages*',
        'packages/cli/src/verify-*',
      ]),
    );
    const runs = Object.values(doc.jobs).flatMap((job) => job.steps.map((step) => step.run ?? ''));
    expect(runs).toContain('bun run scripts/tutorial-run.ts');
    const ci = await Bun.file(`${repoRoot()}/.github/workflows/ci.yml`).text();
    expect(ci).not.toContain('tutorial-run');
  });
});

test('each app the pages made has its test services stopped, and one that stays up is said', async () => {
  const start = await mkdtemp(join(tmpdir(), 'tutorial-run-services-'));
  try {
    const file = (app: string) => `${app}/docker/docker-compose.test.yml`;
    await Bun.write(join(start, file('blog')), 'name: blog-test\n');
    await Bun.write(join(start, file('shop')), 'name: shop-test\n');
    await Bun.write(join(start, file('my $(app)')), 'name: my-app-test\n');
    await Bun.write(join(start, 'notes/readme.md'), 'an app with no services');
    const asked: string[] = [];
    const left = await stopTestServices(start, async (command, cwd) => {
      asked.push(command);
      expect(cwd).toBe(start);
      return command.includes('shop')
        ? { code: 1, output: 'no daemon for postgres://app:hunter2-x@db\n', cwd }
        : { code: 0, output: '', cwd };
    });
    const down = (app: string) => `docker compose -f ${file(app)} down --volumes`;
    // A directory is a name, never a word of the command: this one is one argument, and runs nothing.
    const spaced = `docker compose -f '${file('my $(app)')}' down --volumes`;
    expect(asked.toSorted()).toEqual([spaced, down('blog'), down('shop')]);
    expect(left).toEqual([`${down('shop')} exited 1: no daemon for postgres://app:[redacted]@db`]);
  } finally {
    await rm(start, { recursive: true, force: true });
  }
});

test('a stack that would not stop is in the JSON answer too, and turns no page red', () => {
  const outcome = { findings: [], ran: 12, skipped: ['wiki/T.md:7 (serves until stopped)'] };
  const left = ['docker compose -f shop/x.yml down --volumes exited 1: no daemon'];
  const result = tutorialResult(outcome, left);
  expect(result).toMatchObject({
    ok: true,
    data: { ran: 12, skipped: outcome.skipped, stillUp: left },
  });
  expect(result.lines).toEqual([
    '  no-run   wiki/T.md:7 (serves until stopped)',
    `  still up ${left[0] ?? ''}`,
  ]);
  const finding = { code: 'X_DOC_TUTORIAL_DIVERGED', cause: 'c', fix: 'f' };
  expect(tutorialResult({ ...outcome, findings: [finding] }, [])).toMatchObject({
    ok: false,
    summary: 'a page diverged after 12 step(s)',
    findings: [finding],
  });
});
