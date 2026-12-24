// `.github/workflows/next-sync.yml`'s three shell steps, RUN: each step's real `run:` script under
// bash against a throwaway origin and a `gh` stub on PATH. A clean merge crosses from the read-only
// job as a bundle, reaches `next` and dispatches ci.yml; a conflict pushes nothing and names its files;
// a bundle holding anything but the merge is refused; a merge the job token may not push (it touches
// `.github/workflows/`) pushes nothing unless `NEXT_SYNC_TOKEN` is set; the report files one issue,
// comments on its twin, and closes it on a clean week. The shape test holds the text; this, the act.

import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { chmod } from 'node:fs/promises'; // why: Bun has no chmod.
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { TEMP_TREE_GIT_ENV, tempTrees } from '../packages/testing/src/temp-tree';
import { readWorkflow } from './lib/ci-workflow-read';
import { REPO_SCAN_TIMEOUT_MS, repoRoot, run } from './lib/run';
import { fixtureEnv, syncRepos } from './next-sync-fixture';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

const trees = tempTrees();
afterAll(() => trees.dispose());
let steps = 0;
const TREE_CONFIG = Number(TEMP_TREE_GIT_ENV['GIT_CONFIG_COUNT'] ?? '0');

const workflow = await readWorkflow('next-sync.yml');
const script = (job: string): string => workflow.jobs?.[job]?.steps?.find((s) => s.run)?.run ?? '';
const REPO = 'owner/repo';
const PUSH_URL = `https://x-access-token:tok@github.com/${REPO}.git`;
/** The push URL with `NEXT_SYNC_TOKEN`, the workflow-scoped token, in place of the job token. */
const PAT_URL = `https://x-access-token:pat@github.com/${REPO}.git`;
const WORKFLOW_FILE = '.github/workflows/new.yml';

/** Two adjacent facts: the version stamp `main` moves, and one `next` owns. */
const manifest = (version: string, floor: string): string =>
  `{\n  "version": "${version}",\n  "floor": "${floor}"\n}\n`;

async function scratch(): Promise<string> {
  return trees.make('next-sync-');
}

const stub = async (bin: string, name: string, body: string): Promise<void> => {
  await Bun.write(join(bin, name), `#!/usr/bin/env bash\n${body}`);
  await chmod(join(bin, name), 0o755);
};

/** A `gh` that appends its argv to `calls` and answers `issue list` with `$GH_ISSUES`. */
async function ghStub(dir: string): Promise<string> {
  const bin = join(dir, 'bin');
  await stub(
    bin,
    'gh',
    'echo "$*" >> "$GH_CALLS"\nif [ "$1 $2" = "issue list" ]; then echo "$GH_ISSUES"; fi\n',
  );
  return bin;
}

const bash = async (body: string, cwd: string, env: Record<string, string>) => {
  steps += 1;
  const file = join(cwd, '..', `step-${steps}.sh`);
  await Bun.write(file, body);
  return run(['bash', file], { cwd, env: { ...fixtureEnv(), ...env } });
};

/** The step's outputs, single-line and heredoc alike, as the runner reads `$GITHUB_OUTPUT`. */
const outputsOf = (text: string): Record<string, string> => {
  const out: Record<string, string> = {};
  const lines = text.split('\n');
  for (let at = 0; at < lines.length; at += 1) {
    const heredoc = /^(\w+)<<(\w+)$/.exec(lines[at] ?? '');
    if (heredoc === null) {
      const [name = '', ...value] = (lines[at] ?? '').split('=');
      if (name !== '') out[name] = value.join('=');
      continue;
    }
    const end = lines.indexOf(heredoc[2] ?? '', at + 1);
    expect(end).toBeGreaterThan(at);
    out[heredoc[1] ?? ''] = lines.slice(at + 1, end).join('\n');
    at = end;
  }
  return out;
};

/** origin (bare) with `main` and `next`, and a clone of it standing in for each job's checkout. */
async function repos(conflict: boolean, workflowChange = false) {
  const dir = await scratch();
  const at = await syncRepos(dir, { 'a.txt': 'one\n', 'package.json': manifest('1.0.0', '1') });
  await at.push('next', 'a break', {
    'b.txt': 'a break\n',
    ...(conflict ? { 'a.txt': 'next\n' } : {}),
  });
  await at.push('main', 'a fix', {
    'a.txt': 'main\n',
    ...(workflowChange ? { [WORKFLOW_FILE]: 'name: new\n' } : {}),
  });
  const bin = await ghStub(dir);
  // The throwaway tree holds no scripts/: the step's `bun` runs the real one, at its cwd.
  const driver = join(dir, 'next-sync-driver.ts');
  await Bun.write(
    driver,
    `import { report } from ${JSON.stringify(join(repoRoot(), 'scripts/lib/log.ts'))};
import { nextSync } from ${JSON.stringify(join(repoRoot(), 'scripts/next-sync.ts'))};
report(await nextSync(process.cwd()), true);
`,
  );
  await stub(
    bin,
    'bun',
    `[ "$*" = "--no-install run scripts/next-sync.ts --json" ] || exit 9\nexec '${process.execPath}' '${driver}'\n`,
  );
  const base = {
    PATH: `${bin}:${Bun.env['PATH'] ?? ''}`,
    GH_CALLS: join(dir, 'calls'),
    RUNNER_TEMP: join(dir, 'runner'),
  };
  await Bun.write(join(base.RUNNER_TEMP, '.keep'), '');
  const push = {
    ...base,
    GH_TOKEN: 'tok',
    GITHUB_REPOSITORY: REPO,
    // The push URL the step names, routed to the local origin.
    // Appended after the temp tree's own config entries, which it numbers from 0.
    GIT_CONFIG_COUNT: String(TREE_CONFIG + 1),
    [`GIT_CONFIG_KEY_${TREE_CONFIG}`]: `url.${at.origin}.insteadOf`,
    [`GIT_CONFIG_VALUE_${TREE_CONFIG}`]: PUSH_URL,
  };
  /** Only the `NEXT_SYNC_TOKEN` URL reaches origin: a job-token push lands in a missing repo. */
  const withPat = {
    ...push,
    NEXT_SYNC_TOKEN: 'pat',
    GIT_CONFIG_COUNT: String(TREE_CONFIG + 2),
    [`GIT_CONFIG_VALUE_${TREE_CONFIG}`]: PAT_URL,
    [`GIT_CONFIG_KEY_${TREE_CONFIG + 1}`]: `url.${join(dir, 'nowhere.git')}.insteadOf`,
    [`GIT_CONFIG_VALUE_${TREE_CONFIG + 1}`]: PUSH_URL,
  };
  /** One job's step in the clone, back on `main` as its checkout is, and the outputs it wrote. */
  const step = async (job: 'merge' | 'push', env: Record<string, string>) => {
    await at.g(at.work, 'switch', '--quiet', '--force', 'main');
    const file = join(dir, `output-${job}`);
    const out = await bash(script(job), at.work, { ...env, GITHUB_OUTPUT: file });
    const wrote = (await Bun.file(file).exists()) ? await Bun.file(file).text() : '';
    return { ok: out.ok, output: out.output, outputs: outputsOf(wrote) };
  };
  const calls = async () =>
    (await Bun.file(base.GH_CALLS).exists()) ? Bun.file(base.GH_CALLS).text() : '';
  const next = () => at.g(at.origin, 'rev-parse', 'refs/heads/next');
  return { ...at, base, pushEnv: push, withPat, step, calls, next };
}

describe('unit · next-sync.yml · the merge step, run', () => {
  test('a clean merge lands on next and ci.yml is dispatched there', async () => {
    const { origin, base, pushEnv, g, step, calls, next } = await repos(false);
    const before = await next();
    const merged = await step('merge', base);
    expect(merged).toMatchObject({
      ok: true,
      outputs: { state: 'merged', blocked: '', files: '' },
    });
    // The job that ran the script pushed nothing: only the push job holds a token.
    expect(await next()).toBe(before);
    const pushed = await step('push', pushEnv);
    expect(pushed).toMatchObject({ ok: true, outputs: { blocked: '' } });
    expect(await next()).not.toBe(before);
    // next now holds main.
    await g(origin, 'merge-base', '--is-ancestor', 'refs/heads/main', 'refs/heads/next');
    expect(await calls()).toBe('workflow run ci.yml --ref next\n');
  });

  test('a conflict pushes nothing and hands on the conflicted file', async () => {
    const { base, step, calls, next } = await repos(true);
    const before = await next();
    const merged = await step('merge', base);
    expect(merged).toMatchObject({
      ok: true,
      outputs: { state: 'blocked', blocked: 'conflict', files: 'a.txt' },
    });
    expect(await next()).toBe(before);
    expect(await calls()).toBe('');
  });

  test('a next that already holds main hands on nothing to push', async () => {
    const { origin, base, g, step } = await repos(false);
    await g(origin, 'update-ref', 'refs/heads/next', 'refs/heads/main');
    expect(await step('merge', base)).toMatchObject({
      ok: true,
      outputs: { state: 'current', blocked: '', files: '' },
    });
  });

  test('a merge that could not run is red, its annotation the finding', async () => {
    const { origin, base, g, step } = await repos(false);
    await g(origin, 'update-ref', '-d', 'refs/heads/next');
    const merged = await step('merge', base);
    expect(merged.ok).toBe(false);
    expect(merged.outputs).toEqual({});
    expect(merged.output).toContain('::error::origin has no next branch');
    expect(merged.output).toContain('git push origin origin/main:refs/heads/next');
  });

  test('a merge touching .github/workflows/ is never pushed with the job token, and is handed on', async () => {
    // GitHub refuses a GITHUB_TOKEN push that creates or updates a workflow file: pushing would fail
    // the run with no issue, and next would fall behind unseen.
    const { base, pushEnv, step, calls, next } = await repos(false, true);
    const before = await next();
    await step('merge', base);
    expect(await step('push', pushEnv)).toMatchObject({
      ok: true,
      outputs: { blocked: 'workflows', files: WORKFLOW_FILE },
    });
    expect(await next()).toBe(before);
    expect(await calls()).toBe('');
  });

  test('with NEXT_SYNC_TOKEN set, a workflow-touching merge is pushed with it', async () => {
    const { origin, base, withPat, g, step, calls } = await repos(false, true);
    await step('merge', base);
    expect(await step('push', withPat)).toMatchObject({ ok: true, outputs: { blocked: '' } });
    await g(origin, 'merge-base', '--is-ancestor', 'refs/heads/main', 'refs/heads/next');
    // A push made with a personal token starts ci.yml on next itself: no second dispatch.
    expect(await calls()).toBe('');
  });
});

describe('unit · next-sync.yml · the push step reads back what it was handed', () => {
  /** Rewrites the bundle to a tip the script never makes, the way a hostile merge job could. */
  const tampered = async (edit: 'commit' | 'merge') => {
    const at = await repos(false);
    await at.step('merge', at.base);
    const { g, work } = at;
    await g(work, 'switch', '--quiet', '--force', 'chore/next-sync');
    await Bun.write(join(work, 'planted.txt'), 'planted\n');
    await g(work, 'add', '-A');
    await g(
      work,
      'commit',
      '--quiet',
      ...(edit === 'merge' ? ['--amend', '--no-edit'] : ['-m', 'x']),
    );
    const bundle = join(at.base.RUNNER_TEMP, 'next-sync/merge.bundle');
    await g(work, 'bundle', 'create', bundle, 'chore/next-sync', '^origin/next', '^origin/main');
    const before = await at.next();
    const pushed = await at.step('push', at.pushEnv);
    return { pushed, moved: (await at.next()) !== before, calls: await at.calls() };
  };

  test('the stamps the script resolved, over a major it joined, pass', async () => {
    const at = await repos(false);
    const cut = await at.next();
    await at.g(at.work, 'push', '--quiet', 'origin', `${cut}:refs/pull/5/head`);
    await at.push('main', 'chore: release 2.0.0 (#5)', { 'b.txt': 'a break, reviewed\n' });
    await at.push('main', 'a patch', { 'package.json': manifest('2.0.1', '1') });
    await at.push('next', 'the next break', { 'package.json': manifest('1.0.0', '2') });
    expect(await at.step('merge', at.base)).toMatchObject({ outputs: { state: 'merged' } });
    expect(await at.step('push', at.pushEnv)).toMatchObject({ ok: true, outputs: { blocked: '' } });
    expect(await at.g(at.origin, 'show', 'refs/heads/next:package.json')).toBe(
      manifest('2.0.1', '2').trim(),
    );
    expect(await at.g(at.origin, 'show', 'refs/heads/next:b.txt')).toBe('a break, reviewed');
  });

  /** Pushes a commit forged over `parents` holding `tree`, handed on as the merge job's bundle. */
  const forged = async (
    at: Awaited<ReturnType<typeof repos>>,
    tree: string,
    parents: readonly string[],
  ) => {
    const { g, work } = at;
    await at.step('merge', at.base);
    const sides = parents.flatMap((parent) => ['-p', parent]);
    const tip = await g(work, 'commit-tree', `${tree}^{tree}`, ...sides, '-m', 'x');
    await g(work, 'update-ref', 'refs/heads/chore/next-sync', tip);
    const bundle = join(at.base.RUNNER_TEMP, 'next-sync/merge.bundle');
    await g(work, 'bundle', 'create', bundle, 'chore/next-sync', '^origin/next', '^origin/main');
    const before = await at.next();
    const pushed = await at.step('push', at.pushEnv);
    return { pushed, moved: (await at.next()) !== before, calls: await at.calls() };
  };
  const REFUSED = { pushed: { ok: false }, moved: false, calls: '' };

  test("a merge holding main's tree whole, next's own commits dropped, is refused", async () => {
    const got = await forged(await repos(false), 'origin/main', ['origin/next', 'origin/main']);
    expect(got).toMatchObject(REFUSED);
    expect(got.pushed.output).toContain('b.txt');
  });

  test('next hidden behind a third parent is refused: its content is in no comparison', async () => {
    const parents = ['origin/main~1', 'origin/main', 'origin/next'];
    const got = await forged(await repos(false), 'origin/main', parents);
    expect(got).toMatchObject(REFUSED);
    expect(got.pushed.output).toContain('is not a merge of two');
  });

  test('a major is no excuse for commits its release PR never carried', async () => {
    const at = await repos(false);
    const old = await at.g(at.origin, 'rev-parse', 'refs/heads/next~1');
    await at.g(at.work, 'push', '--quiet', 'origin', `${old}:refs/pull/5/head`);
    await at.push('main', 'chore: release 2.0.0 (#5)', { 'a.txt': 'two\n' });
    const got = await forged(at, 'origin/main', ['origin/next', 'origin/main']);
    expect(got).toMatchObject(REFUSED);
    expect(got.pushed.output).toContain('b.txt');
  });

  test('a commit on top of the merge is refused', async () => {
    const got = await tampered('commit');
    expect(got).toMatchObject({ pushed: { ok: false }, moved: false, calls: '' });
    expect(got.pushed.output).toContain('is not a merge');
  });

  test('a file planted in the merge commit is refused and named', async () => {
    const got = await tampered('merge');
    expect(got).toMatchObject({ pushed: { ok: false }, moved: false, calls: '' });
    expect(got.pushed.output).toContain('planted.txt');
  });
});

describe('unit · next-sync.yml · the report step, run', () => {
  const TITLE = 'next-sync: main is not merged into next';
  const report = async (
    blocked: '' | 'conflict' | 'workflows',
    issues: readonly object[],
    result: 'success' | 'failure' = 'success',
    pushed: 'success' | 'failure' | 'skipped' = 'success',
  ) => {
    const dir = await scratch();
    const bin = await ghStub(dir);
    const env = {
      PATH: `${bin}:${Bun.env['PATH'] ?? ''}`,
      GH_CALLS: join(dir, 'calls'),
      GH_ISSUES: JSON.stringify(issues),
      BLOCKED: blocked,
      MERGE_RESULT: result,
      PUSH_RESULT: pushed,
      FILES: 'a.txt',
      RUN_URL: 'https://example.test/run/1',
      RUNNER_TEMP: dir,
    };
    await Bun.write(join(dir, 'work', '.keep'), '');
    const out = await bash(script('report'), join(dir, 'work'), env);
    const [list, ...calls] = (await Bun.file(env.GH_CALLS).text()).split('\n').filter(Boolean);
    // The lookup comes first, every time: nothing is filed or closed unread.
    expect(list).toStartWith('issue list --state open --author app/github-actions --search ');
    const bodyFile = Bun.file(join(dir, 'next-sync.md'));
    return { ok: out.ok, calls, body: (await bodyFile.exists()) ? await bodyFile.text() : '' };
  };

  test('a conflict with no twin open files one issue, and the run is red', async () => {
    const got = await report('conflict', [{ number: 9, title: `${TITLE} (old)` }]);
    expect(got.ok).toBe(false);
    expect(got.calls).toHaveLength(1);
    expect(got.calls[0]).toStartWith(`issue create --title ${TITLE} --body-file `);
    expect(got.body).toContain('a.txt');
    expect(got.body).toContain('bun run scripts/next-sync.ts');
    expect(got.body).toContain('git push origin chore/next-sync:next');
  });

  test('a conflict with its twin open comments on it', async () => {
    const got = await report('conflict', [{ number: 7, title: TITLE }]);
    expect(got.ok).toBe(false);
    expect(got.calls[0]).toStartWith('issue comment 7 --body-file ');
    expect(got.calls).toHaveLength(1);
  });

  test('a clean week closes the open twin, and is green', async () => {
    const got = await report('', [{ number: 7, title: TITLE }]);
    expect(got.ok).toBe(true);
    expect(got.calls).toEqual([
      'issue close 7 --comment main merged cleanly into next: https://example.test/run/1',
    ]);
  });

  test('a merge job that failed files the issue with the run, never closes it, and is red', async () => {
    const opened = await report('', [], 'failure');
    expect(opened.ok).toBe(false);
    expect(opened.calls).toHaveLength(1);
    expect(opened.calls[0]).toStartWith(`issue create --title ${TITLE} --body-file `);
    expect(opened.body).toContain('https://example.test/run/1');
    expect(opened.body).toContain('gh workflow run next-sync.yml');
    const twin = await report('', [{ number: 7, title: TITLE }], 'failure');
    expect(twin.ok).toBe(false);
    expect(twin.calls).toHaveLength(1);
    expect(twin.calls[0]).toStartWith('issue comment 7 --body-file ');
  });

  test('a push job that failed files the issue too: a refused push is not a clean week', async () => {
    const got = await report('', [{ number: 7, title: TITLE }], 'success', 'failure');
    expect(got.ok).toBe(false);
    expect(got.calls).toHaveLength(1);
    expect(got.calls[0]).toStartWith('issue comment 7 --body-file ');
    expect(got.body).toContain('push job: failure');
  });

  test('a clean week with nothing open does nothing, whether or not there was a merge to push', async () => {
    expect(await report('', [])).toMatchObject({ ok: true, calls: [] });
    expect(await report('', [], 'success', 'skipped')).toMatchObject({ ok: true, calls: [] });
  });

  test('a full page of look-alikes is no answer: red, and nothing filed or closed', async () => {
    const page = Array.from({ length: 100 }, (_, n) => ({
      number: n + 1,
      title: `${TITLE} (${n})`,
    }));
    expect(await report('', page)).toMatchObject({ ok: false, calls: [] });
    expect(await report('conflict', page)).toMatchObject({ ok: false, calls: [] });
    // One short of the page, the list is whole and the answer is "none open".
    expect(await report('', page.slice(1))).toMatchObject({ ok: true, calls: [] });
  });

  test('a workflow-touching merge files the same issue with the command to push it, and is red', async () => {
    const got = await report('workflows', []);
    expect(got.ok).toBe(false);
    expect(got.calls).toHaveLength(1);
    expect(got.calls[0]).toStartWith(`issue create --title ${TITLE} --body-file `);
    expect(got.body).toContain('a.txt');
    expect(got.body).toContain(
      'bun run scripts/next-sync.ts && git push origin chore/next-sync:next',
    );
    expect(got.body).toContain('NEXT_SYNC_TOKEN');
    expect(got.body).not.toContain('Files a person decides');
  });
});
