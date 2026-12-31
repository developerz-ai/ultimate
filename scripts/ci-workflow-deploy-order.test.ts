// Both deploy workflows' deciding step, RUN: its real script under bash, over a registry and a site
// that answer as the real ones do. Whatever order ci's runs end in, an older commit never replaces a
// newer one, every newer one is published, and nothing is read out of an earlier run.

import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { chmod } from 'node:fs/promises'; // why: Bun has no chmod.
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { tempTrees } from '../packages/testing/src/temp-tree';
import { expr, jobOf, readWorkflow, text } from './lib/ci-workflow-read';
import { REPO_SCAN_TIMEOUT_MS, repoRoot, run } from './lib/run';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

const trees = tempTrees();
afterAll(() => trees.dispose());

const FILES = ['deploy-docs-site.yml', 'deploy-social-demo.yml'] as const;
type File = (typeof FILES)[number];

/** main, oldest first. */
const MAIN = ['a', 'b', 'c'].map((letter) => letter.repeat(40));
const [A = '', B = '', C = ''] = MAIN;
const at = (commit: string): number => MAIN.findIndex((one) => one.startsWith(commit));

const GH = `#!/usr/bin/env bash
if [ -n "$NO_COMPARE" ]; then echo 'HTTP 502' >&2; exit 1; fi
case "$*" in "api repos/o/r/compare/$BASE...$SHA --jq .status") echo "$STATUS" ;; *) echo "no answer for: $*" >&2; exit 1 ;; esac
`;
/** `imagetools inspect` over an image of one platform, as buildx 0.39 prints it. */
const DOCKER = `#!/usr/bin/env bash
case "$*" in 'buildx imagetools inspect r.test/demo:latest --format {{json .Image}}') cat "$DIR/image.json" ;; *) exit 1 ;; esac
`;

/** What is published: a commit, or an answer that names none, and the status it comes with. */
type Published = string | { readonly status: number; readonly body: string };

/** The step over `published`: whether it lets `commit` out, and what it said. */
async function decide(
  file: File,
  commit: string,
  published: Published,
  { noCompare = '', job = 'build' } = {},
) {
  const dir = await trees.make('deploy-order-');
  const { status, body } =
    typeof published === 'string' ? { status: 200, body: `${published}\n` } : published;
  using site = Bun.serve({
    port: 0,
    fetch: ({ url }) =>
      new URL(url).pathname === '/revision.txt'
        ? new Response(body, { status })
        : new Response('', { status: 500 }),
  });
  const short = body.trim().slice(0, 7);
  const image = { config: { Env: ['PATH=/usr/bin', 'PORT=3000', `BUILD_ID=sha-${short}`] } };
  if (status === 200) await Bun.write(join(dir, 'image.json'), JSON.stringify(image));
  await Bun.write(join(dir, 'bin/gh'), GH);
  await Bun.write(join(dir, 'bin/docker'), DOCKER);
  for (const name of ['gh', 'docker']) await chmod(join(dir, 'bin', name), 0o755);
  const output = join(dir, 'output');
  await Bun.write(output, '');

  const { steps = [] } = jobOf(await readWorkflow(file), job);
  const step = steps.find((one) => one.id === 'due');
  await Bun.write(join(dir, 'step.sh'), text(step?.run));
  const order = Math.sign(at(commit) - at(short));
  const ended = await run(['bash', '-e', join(dir, 'step.sh')], {
    cwd: dir,
    env: {
      ...{ PATH: `${join(dir, 'bin')}:${process.env['PATH'] ?? ''}`, DIR: dir },
      ...{ GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '7', GITHUB_OUTPUT: output, RUNNER_TEMP: dir },
      ...{ SHA: commit, IMAGE: 'r.test/demo', SITE_ORIGIN: `http://127.0.0.1:${site.port}/` },
      ...{ BASE: file === 'deploy-docs-site.yml' ? body.trim() : short, NO_COMPARE: noCompare },
      STATUS: ['behind', 'identical', 'ahead'][order + 1],
    },
  });
  const said = (await Bun.file(output).text()).trim();
  return { due: said.replace('due=', ''), ok: ended.ok, output: ended.output };
}

describe.each(FILES)('unit · %s · an older commit never replaces a newer one', (file) => {
  test.each([
    ['in order', [A, B, C]],
    ['the newest first', [C, A, B]],
    ['the newest in the middle', [B, C, A]],
    ['the newest last', [B, A, C]],
  ])(
    'three green commits whose ci runs end %s: what is published only moves on',
    async (_why, ended) => {
      let published = A;
      const out: string[] = [];
      for (const commit of ended) {
        const { due, ok } = await decide(file, commit, published);
        expect(ok).toBe(true);
        if (due !== 'true') continue;
        published = commit;
        out.push(commit);
      }
      expect(published).toBe(C);
      expect(out).toEqual([...out].sort());
    },
  );

  // The tip may be red, or still judged: whether it ever goes out is not known.
  test('a green commit goes out though main has moved on from it', async () => {
    expect((await decide(file, B, A)).due).toBe('true');
  });

  test('the commit that is published goes out again: by hand, or after a run that failed half-way', async () => {
    expect((await decide(file, B, B)).due).toBe('true');
  });

  test.each([
    ['the answer names no commit', { status: 200, body: '<!doctype html>' }, ''],
    ['the answer is a refusal', { status: 403, body: '' }, ''],
    ['GitHub does not say which is newer', A, 'yes'],
  ])('%s: the run fails, and lets nothing out', async (_why, published, noCompare) => {
    const { ok, due } = await decide(file, C, published, { noCompare });
    expect([ok, due]).toEqual([false, '']);
  });

  // What was read holds only while nothing else publishes, and a waiting run that another replaces is
  // a commit that never goes out.
  test('one run at a time, whatever started it, and none that waits is dropped', async () => {
    const { concurrency } = await readWorkflow(file);
    expect(concurrency).toEqual({
      group: file.replace('.yml', ''),
      'cancel-in-progress': false,
      queue: 'max',
    });
  });

  test('all that publishes waits for the decision', async () => {
    const { jobs = {} } = await readWorkflow(file);
    const { steps = [] } = jobs['build'] ?? {};
    const after = steps.slice(steps.findIndex((step) => step.id === 'due') + 1);
    expect(after.length).toBeGreaterThan(0);
    for (const step of after) expect(step.if).toBe("steps.due.outputs.due != 'false'");
    for (const [name, job] of Object.entries(jobs)) {
      if (name === 'build') continue;
      expect(job.needs).toBe('build');
      expect(text(job.if)).toEndWith("needs.build.outputs.due != 'false'");
    }
  });

  test('nothing in it reads an earlier run', async () => {
    const source = await Bun.file(`${repoRoot()}/.github/workflows/${file}`).text();
    expect(source).not.toMatch(/gh run list|actions\/runs|^ *actions: read/m);
  });
});

// `gh run rerun --failed` runs `deploy` alone, with the answer `build` gave in the attempt before.
describe('unit · deploy-docs-site.yml · a re-run of deploy alone', () => {
  const file = 'deploy-docs-site.yml';

  test('asks again first, by the step build asked with, and publishes nothing older', async () => {
    const workflow = await readWorkflow(file);
    const [asks, publishes, ...more] = jobOf(workflow, 'deploy').steps ?? [];
    expect(asks).toEqual(jobOf(workflow, 'build').steps?.find((step) => step.id === 'due') ?? {});
    expect(text(publishes?.uses)).toStartWith('actions/deploy-pages@');
    expect(publishes?.if).toBe("steps.due.outputs.due != 'false'");
    expect(more).toEqual([]);
    expect(jobOf(workflow, 'deploy').permissions).toMatchObject({ contents: 'read' });
    expect((await decide(file, A, B, { job: 'deploy' })).due).toBe('false');
    expect((await decide(file, B, A, { job: 'deploy' })).due).toBe('true');
  });
});

describe('unit · deploy-social-demo.yml · a re-run of served alone', () => {
  /** The step beside a demo that serves another build, which GitHub calls `status` of this one. */
  const served = async (status: string) => {
    const dir = await trees.make('deploy-served-');
    const answers = {
      curl: 'printf sha-bbbbbbb',
      gh: `[ "$2" = repos/o/r/compare/bbbbbbb...aaaaaaa ] && [ -n "${status}" ] && echo "${status}"`,
      bunx: 'echo "asked: $*"',
    };
    for (const [name, answer] of Object.entries(answers)) {
      await Bun.write(join(dir, 'bin', name), `#!/usr/bin/env bash\n${answer}\n`);
      await chmod(join(dir, 'bin', name), 0o755);
    }
    const { steps = [] } = jobOf(await readWorkflow('deploy-social-demo.yml'), 'served');
    await Bun.write(join(dir, 'step.sh'), text(steps.at(-1)?.run));
    const env = {
      ...{ PATH: `${join(dir, 'bin')}:${process.env['PATH'] ?? ''}`, GITHUB_REPOSITORY: 'o/r' },
      ...{ BUILD: 'sha-aaaaaaa', DEMO: 'https://demo.test' },
    };
    return run(['bash', '-e', join(dir, 'step.sh')], { cwd: dir, env });
  };

  test('a newer build is live: said, and green, with no wait for one that is gone', async () => {
    const { ok, output } = await served('behind');
    expect(ok).toBe(true);
    expect(output).toContain('the demo serves sha-bbbbbbb, which is newer than sha-aaaaaaa');
    expect(output).not.toContain('asked:');
  });

  test.each(['ahead', 'identical', ''])(
    'GitHub says "%s": the demo is waited for',
    async (status) => {
      const { ok, output } = await served(status);
      expect(ok).toBe(true);
      expect(output).toContain('asked: x deploy verify');
      expect(output).toContain('--build sha-aaaaaaa --timeout 10m');
    },
  );
});

describe('unit · what is published says which commit it is', () => {
  test('the docs site: a 404 is a site from before it said, and the build writes the file', async () => {
    const file = 'deploy-docs-site.yml';
    expect((await decide(file, C, { status: 404, body: 'Not Found' })).due).toBe('true');
    const { steps = [] } = jobOf(await readWorkflow(file), 'build');
    const build = steps.find((step) => text(step.run).includes('x build --target static'));
    expect(text(build?.run)).toMatch(/"\$SHA" > \S+docs-site\/revision\.txt"$/m);
    expect(build?.env?.['SHA']).toBe(steps.find((step) => step.id === 'due')?.env?.['SHA'] ?? '');
  });

  // buildx pushes the tags one after the other, in the order given (read off a registry's log, buildx
  // 0.39): one cut off after the tag that is rolled and before the one that is read forgets a publish.
  test('the demo: the tag that is read is pushed before the tag the updater rolls', async () => {
    const { steps = [] } = jobOf(await readWorkflow('deploy-social-demo.yml'), 'build');
    const push = steps.find((step) =>
      text(step.uses).startsWith('docker/build-push-action@'),
    )?.with;
    const image = expr('env.IMAGE');
    expect(text(push?.['tags']).trim().split('\n')).toEqual([
      `${image}:latest`,
      `${image}:${expr('steps.built.outputs.sha')}`,
      `${image}:${expr('steps.built.outputs.short')}`,
    ]);
    expect(text(push?.['build-args']).trim()).toBe(`BUILD_ID=${expr('steps.built.outputs.short')}`);
  });
});
