// Where the image workflow pushes, and with whose credential: GHCR on the job's own token when
// nothing is set, any other registry from repository variables and one secret. The two steps that
// decide it are executed against a stand-in `docker`, because the mistake they must not make — the
// job token handed to somebody else's registry — reads like a login in the log.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp, chmod or recursive remove.
import { chmod, mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no temp-directory primitive.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { YAML } from 'bun';
import { imageWorkflow } from './image.yml';

interface Step {
  readonly name?: string;
  readonly run?: string;
  readonly env?: Readonly<Record<string, string>>;
}
interface Workflow {
  readonly jobs?: Readonly<
    Record<
      string,
      { readonly env?: Readonly<Record<string, string>>; readonly steps?: readonly Step[] }
    >
  >;
}

const publish = () =>
  (YAML.parse(imageWorkflow('ci')) as Workflow).jobs?.['publish'] ??
  expect.unreachable('no publish job');
const step = (name: string): Step =>
  publish().steps?.find((one) => one.name === name) ?? expect.unreachable(`no step "${name}"`);
const expr = (body: string): string => ['$', '{{ ', body, ' }}'].join('');

const SHA = '0123456789abcdef0123456789abcdef01234567';

describe('unit · the registry the image workflow pushes to', () => {
  test('GHCR and this repository, unless a repository variable says otherwise', () => {
    expect(publish().env).toEqual({ REGISTRY: expr("vars.IMAGE_REGISTRY || 'ghcr.io'") });
    expect(step('name the image').env?.['REPOSITORY']).toBe(
      expr('vars.IMAGE_REPOSITORY || github.repository'),
    );
    const login = step('log in to the registry').env ?? {};
    expect(login).toEqual({
      USERNAME: expr('vars.IMAGE_REGISTRY_USERNAME'),
      PASSWORD: expr('secrets.IMAGE_REGISTRY_PASSWORD'),
      JOB_TOKEN: expr('github.token'),
    });
  });

  test('every setting the header tells an owner to make is one the job reads, and no other', () => {
    const text = imageWorkflow('ci');
    const told = [...text.matchAll(/^# +gh (variable|secret) set (\w+)/gm)].map(
      (match) => `${match[1] === 'secret' ? 'secrets' : 'vars'}.${match[2] ?? ''}`,
    );
    const read = [...text.matchAll(/\{\{ ((?:vars|secrets)\.\w+)/g)].map((match) => match[1] ?? '');
    expect([...new Set(told)].sort()).toEqual([...new Set(read)].sort());
    expect(told).toHaveLength(4);
  });

  // zizmor's template-injection: a variable is a string somebody typed.
  test('no script holds an expression', () => {
    for (const one of publish().steps ?? []) expect(one.run ?? '').not.toContain('{{');
  });
});

/** `docker`, logging its argv and what it was handed on stdin. */
const FAKE_DOCKER = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$CALLS"
[ "$1" != login ] || printf 'stdin %s\\n' "$(cat)" >> "$CALLS"
`;

describe.skipIf(process.platform === 'win32')('unit · the registry steps, executed', () => {
  const dirs: string[] = [];
  afterAll(async () => {
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  });

  const run = async (name: string, env: Readonly<Record<string, string>>) => {
    const dir = await mkdtemp(join(tmpdir(), 'image-yml-'));
    dirs.push(dir);
    await Bun.write(join(dir, 'docker'), FAKE_DOCKER);
    await chmod(join(dir, 'docker'), 0o755);
    const [calls, output] = [join(dir, 'calls.log'), join(dir, 'output')];
    for (const file of [calls, output]) await Bun.write(file, '');
    const child = Bun.spawn(
      ['bash', '--noprofile', '--norc', '-eo', 'pipefail', '-c', step(name).run ?? ''],
      {
        env: {
          PATH: `${dir}:${process.env['PATH'] ?? ''}`,
          CALLS: calls,
          GITHUB_OUTPUT: output,
          GITHUB_ACTOR: 'octocat',
          ...env,
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    const read = async (path: string) =>
      (await Bun.file(path).text()).split('\n').filter((line) => line !== '');
    return { code, stdout, calls: await read(calls), output: await read(output) };
  };

  const naming = (REGISTRY: string, REPOSITORY = 'Acme/Shop') =>
    run('name the image', { REGISTRY, REPOSITORY, SHA });
  const login = (env: Readonly<Record<string, string>>) =>
    run('log in to the registry', { USERNAME: '', PASSWORD: '', JOB_TOKEN: 'job-token', ...env });

  test('the default is ghcr.io/<owner>/<repo>, lower-cased, on the job token', async () => {
    expect((await naming('ghcr.io')).output).toEqual([
      'short=ghcr.io/acme/shop:sha-0123456',
      `full=ghcr.io/acme/shop:${SHA}`,
    ]);
    const { code, calls } = await login({ REGISTRY: 'ghcr.io' });
    expect(code).toBe(0);
    expect(calls).toEqual(['login ghcr.io -u octocat --password-stdin', 'stdin job-token']);
  });

  test('another registry gets its own name, user and password', async () => {
    expect((await naming('registry.example.com:5000', 'team/web')).output[0]).toBe(
      'short=registry.example.com:5000/team/web:sha-0123456',
    );
    const { calls } = await login({
      REGISTRY: 'registry.example.com:5000',
      USERNAME: 'ci',
      PASSWORD: 'theirs',
    });
    expect(calls).toEqual([
      'login registry.example.com:5000 -u ci --password-stdin',
      'stdin theirs',
    ]);
  });

  test('a registry with half a credential is refused, and the job token never leaves', async () => {
    for (const half of [{}, { USERNAME: 'ci' }, { PASSWORD: 'theirs' }]) {
      const { code, stdout, calls } = await login({ REGISTRY: 'registry.example.com', ...half });
      expect(code).not.toBe(0);
      expect(calls).toEqual([]);
      expect(stdout).toContain('::error::');
      expect(stdout).toContain('gh variable set IMAGE_REGISTRY_USERNAME');
      expect(stdout).toContain('gh secret set IMAGE_REGISTRY_PASSWORD');
      expect(stdout).not.toContain('job-token');
    }
  });

  test('a registry that is not a host is refused by name, before anything is built', async () => {
    for (const wrong of ['https://registry.example.com', 'registry.example.com/team', 'a b']) {
      const { code, stdout, output } = await naming(wrong);
      expect(code).not.toBe(0);
      expect(output).toEqual([]);
      expect(stdout).toContain(`IMAGE_REGISTRY is '${wrong}'`);
      expect(stdout).toContain('gh variable set IMAGE_REGISTRY ');
    }
  });
});
