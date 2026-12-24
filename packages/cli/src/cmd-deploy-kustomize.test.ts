// `x deploy --method kustomize` writes a base + overlay from the helm path's own facts: the app's
// `docker/helm/values.yaml` when it has one, `app.config.ts`'s drain through the same `--set`,
// and the same image refusals. Where `kustomize` is on PATH the overlay is built for real.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp, recursive remove, symlink or hard link; these fixtures are synchronous.
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
// why: Bun exposes no tmpdir().
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { isJsonObject, isUltimateError } from '@ultimat3/core';
import { REQUIRED_BUN } from './app-root';
import { deployCommand } from './cmd-deploy';
import { KUSTOMIZE_DEFAULT_DIR, setPairs } from './cmd-deploy-kustomize';
import { parseArgs } from './parse';
import { SPECS } from './registry';
import { names } from './templates/naming';
import { helmFiles } from './templates/scaffold-helm';

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function appRoot(config = "{ name: 'shop' }"): string {
  const dir = mkdtempSync(join(tmpdir(), 'x-deploy-kustomize-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'app.config.ts'), `export const config = ${config};\n`);
  return dir;
}

const run = (argv: readonly string[], cwd: string) =>
  deployCommand.run({
    args: parseArgs(['deploy', '--method', 'kustomize', ...argv], SPECS),
    cwd,
    runner: () => expect.unreachable('--method kustomize spawns nothing'),
    env: {},
    bunVersion: REQUIRED_BUN,
  });

const IMAGE = ['--image', 'ghcr.io/o/shop:1.2'];

/** Every object in one emitted file. */
async function objects(root: string, file: string): Promise<readonly Record<string, unknown>[]> {
  const parsed: unknown = Bun.YAML.parse(await Bun.file(join(root, file)).text());
  return (Array.isArray(parsed) ? parsed : [parsed]).filter(isJsonObject);
}

const at = (value: unknown, ...keys: readonly (string | number)[]): unknown =>
  keys.reduce<unknown>(
    (node, key) =>
      Array.isArray(node) && typeof key === 'number'
        ? node[key]
        : isJsonObject(node)
          ? node[String(key)]
          : undefined,
    value,
  );

const byName = async (root: string, name: string) =>
  (await objects(root, `${KUSTOMIZE_DEFAULT_DIR}/base/deployments.yaml`)).find(
    (object) => at(object, 'metadata', 'name') === name,
  );

describe('unit · x deploy --method kustomize', () => {
  test('writes a base and a production overlay, and reports the apply line', async () => {
    const root = appRoot();
    const result = await run([...IMAGE, '--namespace', 'prod'], root);
    expect(result).toMatchObject({
      ok: true,
      data: {
        method: 'kustomize',
        image: 'ghcr.io/o/shop:1.2',
        release: 'shop',
        namespace: 'prod',
        written: true,
      },
    });
    const [job] = await objects(root, `${KUSTOMIZE_DEFAULT_DIR}/base/migrate-job.yaml`);
    const name = String(at(job, 'metadata', 'name'));
    expect(String(at(result.data, 'apply'))).toContain(
      `kubectl get job -n prod ${name} --ignore-not-found`,
    );
    expect(String(at(result.data, 'apply'))).toContain(
      `kubectl wait -n prod --for=condition=complete job/${name} --timeout=15m`,
    );
    const overlay = await objects(
      root,
      `${KUSTOMIZE_DEFAULT_DIR}/overlays/production/kustomization.yaml`,
    );
    expect(overlay[0]).toMatchObject({ resources: ['../../base'], namespace: 'prod' });
    const base = await objects(root, `${KUSTOMIZE_DEFAULT_DIR}/base/kustomization.yaml`);
    expect(at(base[0], 'resources')).toEqual([
      'deployments.yaml',
      'services.yaml',
      'networkpolicies.yaml',
      'migrate-job.yaml',
    ]);
    expect(
      at(await byName(root, 'shop-web'), 'spec', 'template', 'spec', 'containers', 0, 'image'),
    ).toBe('ghcr.io/o/shop:1.2');
  });

  test('the apply line runs migrate alone and waits for it, then the roles — a rollback too', async () => {
    const root = appRoot();
    const result = await run([...IMAGE, '--timeout', '30m'], root);
    const [job] = await objects(root, `${KUSTOMIZE_DEFAULT_DIR}/base/migrate-job.yaml`);
    const name = String(at(job, 'metadata', 'name'));
    const line = String(at(result.data, 'apply'));
    // One subshell, one rendered snapshot: a re-emit while it waits changes nothing it applies.
    expect(line.startsWith('( set -e; F=$(mktemp); trap \'rm -f "$F"\' EXIT; ')).toBe(true);
    expect(line.endsWith(' )')).toBe(true);
    const steps = line.slice(2, -2).split('; ').slice(3);
    expect(steps).toEqual([
      'kubectl kustomize docker/kustomize/overlays/production > "$F"',
      // Deleted only once its Complete condition is True — terminal for good — never one running
      // or still terminating its pods.
      `if [ "$(kubectl get job ${name} --ignore-not-found -o 'jsonpath={.status.conditions[?(@.type=="Complete")].status}')" = True ]`,
      `then kubectl delete job ${name}`,
      'fi',
      // The Job alone from the snapshot: the roles are not submitted yet.
      'kubectl apply -f "$F" -l app.kubernetes.io/component=migrate',
      // The roles wait on its success: a refused rollback ledger stops the line here.
      `kubectl wait --for=condition=complete job/${name} --timeout=30m`,
      // The same snapshot, so the roles are the ones whose migrate just passed.
      'kubectl apply -f "$F"',
    ]);
    expect(at(result.data, 'migrateJob')).toBe(name);
    // Argo CD applies wave -1 and waits for it to be healthy (a Job: complete) before wave 0.
    expect(at(job, 'metadata', 'annotations')).toEqual({ 'argocd.argoproj.io/sync-wave': '-1' });
    // The component label the second step selects on is the Job's and its NetworkPolicy's alone: the
    // pod is fenced by the apply that starts it, and no role is submitted.
    const labelled: string[] = [];
    for (const file of ['deployments', 'services', 'networkpolicies', 'migrate-job']) {
      for (const object of await objects(root, `${KUSTOMIZE_DEFAULT_DIR}/base/${file}.yaml`)) {
        if (at(object, 'metadata', 'labels', 'app.kubernetes.io/component') === 'migrate') {
          labelled.push(String(object['kind']));
        }
      }
    }
    expect(labelled).toEqual(['NetworkPolicy', 'Job']);
    // The selector is the Job's own labels: it deletes that Job and nothing else.
    expect(at(job, 'metadata', 'labels')).toMatchObject({
      'app.kubernetes.io/instance': 'shop',
      'app.kubernetes.io/component': 'migrate',
    });
    // With migrate off there is no Job to delete, and the line is the apply alone.
    const off = appRoot();
    const values = String(
      helmFiles(names('shop')).find((file) => file.path === 'docker/helm/values.yaml')?.contents,
    );
    mkdirSync(join(off, 'docker', 'helm'), { recursive: true });
    writeFileSync(
      join(off, 'docker', 'helm', 'values.yaml'),
      values.replace(/^migrate:\n {2}enabled: true/m, 'migrate:\n  enabled: false'),
    );
    expect((await run(IMAGE, off)).data).toMatchObject({
      apply: 'kubectl apply -k docker/kustomize/overlays/production',
      migrateJob: null,
    });
  });

  test.skipIf(Bun.which('sh') === null)(
    'the apply line runs under sh: order, a Complete Job deleted, one snapshot applied twice',
    async () => {
      const root = appRoot();
      const result = await run(IMAGE, root);
      const name = String(at(result.data, 'migrateJob'));
      // A kubectl that logs each call. `kustomize` renders the marker file; `wait` re-emits it,
      // as an operator re-running the emit mid-wait would; `apply -f` logs what it was handed.
      const bin = join(root, 'bin');
      mkdirSync(bin);
      writeFileSync(join(root, 'marker'), 'image: old\n');
      writeFileSync(
        join(bin, 'kubectl'),
        [
          '#!/bin/sh',
          'echo "$*" >> "$LOG"',
          'case "$1" in',
          '  kustomize) cat "$MARKER" ;;',
          '  get) echo True ;;',
          '  wait) echo "image: new" > "$MARKER" ;;',
          '  apply) cat "$3" | sed "s/^/  applied: /" >> "$LOG" ;;',
          'esac',
        ].join('\n'),
        { mode: 0o755 },
      );
      const log = join(root, 'log');
      const proc = Bun.spawnSync(
        [String(Bun.which('sh')), '-c', String(at(result.data, 'apply'))],
        {
          cwd: root,
          env: {
            PATH: `${bin}:${process.env['PATH'] ?? ''}`,
            LOG: log,
            MARKER: join(root, 'marker'),
          },
          timeout: 30_000,
        },
      );
      expect({ code: proc.exitCode, stderr: proc.stderr.toString() }).toEqual({
        code: 0,
        stderr: '',
      });
      const lines = (await Bun.file(log).text()).trim().split('\n');
      expect(lines.map((line) => line.split(' ')[0])).toEqual([
        'kustomize',
        'get',
        'delete',
        'apply',
        '',
        'wait',
        'apply',
        '',
      ]);
      expect(lines[2]).toBe(`delete job ${name}`);
      // Both applies read the snapshot taken before the re-emit.
      expect(lines.filter((line) => line.includes('applied:'))).toEqual([
        '  applied: image: old',
        '  applied: image: old',
      ]);
    },
  );

  test('app.config.ts`s drain reaches the grace periods through the helm path`s own --set pairs', async () => {
    const root = appRoot("{ name: 'shop', drain: { deadlineMs: 60000, workerRetireMs: 0 } }");
    await run(IMAGE, root);
    const grace = async (name: string) =>
      at(await byName(root, name), 'spec', 'template', 'spec', 'terminationGracePeriodSeconds');
    expect([await grace('shop-web'), await grace('shop-worker')]).toEqual([80, 70]);
  });

  test('the app`s own docker/helm/values.yaml is the input when it has one', async () => {
    const root = appRoot();
    const values = String(
      helmFiles(names('shop')).find((file) => file.path === 'docker/helm/values.yaml')?.contents,
    ).replace(
      '    enabled: true\n    replicas: 2\n    port: 3000',
      '    enabled: true\n    replicas: 7\n    port: 3000',
    );
    mkdirSync(join(root, 'docker', 'helm'), { recursive: true });
    writeFileSync(join(root, 'docker', 'helm', 'values.yaml'), values);
    await run(IMAGE, root);
    expect(at(await byName(root, 'shop-web'), 'spec', 'replicas')).toBe(7);
  });

  test('--dry-run lists the files and writes none', async () => {
    const root = appRoot();
    const result = await run([...IMAGE, '--dry-run', '--emit', 'out'], root);
    expect(result).toMatchObject({ ok: true, data: { written: false, emit: 'out' } });
    expect(await Bun.file(join(root, 'out', 'base', 'kustomization.yaml')).exists()).toBe(false);
  });

  test('the helm path`s refusals hold: a digest image, a --timeout kubectl wait would refuse', async () => {
    const root = appRoot();
    const code = (pending: Promise<unknown>) =>
      pending.then(
        () => expect.unreachable('accepted what it must refuse'),
        (error: unknown) => (isUltimateError(error) ? error.code : error),
      );
    expect(await code(run(['--image', 'ghcr.io/o/shop@sha256:abc'], root))).toBe('X_CLI_BAD_FLAG');
    expect(await code(run([...IMAGE, '--timeout', '5 m'], root))).toBe('X_CLI_BAD_FLAG');
  });

  test('a symlink under the emit tree is refused before any file is written', async () => {
    const code = (pending: Promise<unknown>) =>
      pending.then(
        () => expect.unreachable('wrote through a symlink'),
        (error: unknown) => (isUltimateError(error) ? error.code : error),
      );
    // A directory component pointing out of the tree: the overlay would land in `outside`.
    const root = appRoot();
    const outside = mkdtempSync(join(tmpdir(), 'x-deploy-kustomize-outside-'));
    dirs.push(outside);
    mkdirSync(join(root, KUSTOMIZE_DEFAULT_DIR, 'overlays'), { recursive: true });
    symlinkSync(outside, join(root, KUSTOMIZE_DEFAULT_DIR, 'overlays', 'production'));
    expect(await code(run(IMAGE, root))).toBe('X_SCAFFOLD_PATH_ESCAPE');
    expect(readdirSync(outside)).toEqual([]);
    // Preflight, not first-write-wins: base/ sorts before overlays/ and is not written either.
    expect(
      await Bun.file(join(root, KUSTOMIZE_DEFAULT_DIR, 'base', 'kustomization.yaml')).exists(),
    ).toBe(false);
    // A generated file itself a link to one outside: never overwritten.
    const leaf = appRoot();
    const victim = join(outside, 'victim.txt');
    writeFileSync(victim, 'keep\n');
    mkdirSync(join(leaf, KUSTOMIZE_DEFAULT_DIR, 'base'), { recursive: true });
    symlinkSync(victim, join(leaf, KUSTOMIZE_DEFAULT_DIR, 'base', 'services.yaml'));
    expect(await code(run(IMAGE, leaf))).toBe('X_SCAFFOLD_PATH_ESCAPE');
    expect(await Bun.file(victim).text()).toBe('keep\n');
    // A link INSIDE the tree: one generated file onto another, or onto a file of the operator's.
    const inner = appRoot();
    const base = join(inner, KUSTOMIZE_DEFAULT_DIR, 'base');
    mkdirSync(base, { recursive: true });
    symlinkSync(join(base, 'deployments.yaml'), join(base, 'services.yaml'));
    expect(await code(run(IMAGE, inner))).toBe('X_SCAFFOLD_PATH_ESCAPE');
    expect(await Bun.file(join(base, 'deployments.yaml')).exists()).toBe(false);
    const own = appRoot();
    const ownBase = join(own, KUSTOMIZE_DEFAULT_DIR, 'base');
    mkdirSync(ownBase, { recursive: true });
    writeFileSync(join(own, KUSTOMIZE_DEFAULT_DIR, 'mine.yaml'), 'keep\n');
    symlinkSync(join(own, KUSTOMIZE_DEFAULT_DIR, 'mine.yaml'), join(ownBase, 'services.yaml'));
    expect(await code(run(IMAGE, own))).toBe('X_SCAFFOLD_PATH_ESCAPE');
    expect(await Bun.file(join(own, KUSTOMIZE_DEFAULT_DIR, 'mine.yaml')).text()).toBe('keep\n');
    // A directory linked onto another of the tree's: two generated paths, one real file.
    const folded = appRoot();
    const tree = join(folded, KUSTOMIZE_DEFAULT_DIR);
    mkdirSync(join(tree, 'base'), { recursive: true });
    mkdirSync(join(tree, 'overlays'), { recursive: true });
    symlinkSync(join(tree, 'base'), join(tree, 'overlays', 'production'));
    expect(await code(run(IMAGE, folded))).toBe('X_SCAFFOLD_PATH_ESCAPE');
    expect(await Bun.file(join(tree, 'base', 'kustomization.yaml')).exists()).toBe(false);
  });

  test('a hard link is never written through: the other name keeps its bytes', async () => {
    // A generated file hard-linked to one the operator owns: the emit replaces the NAME, never
    // the inode, so the operator's file is untouched and the generated one is fresh.
    const root = appRoot();
    const base = join(root, KUSTOMIZE_DEFAULT_DIR, 'base');
    mkdirSync(base, { recursive: true });
    const mine = join(root, 'mine.yaml');
    writeFileSync(mine, 'keep\n');
    linkSync(mine, join(base, 'services.yaml'));
    expect((await run(IMAGE, root)).ok).toBe(true);
    expect(await Bun.file(mine).text()).toBe('keep\n');
    expect(await Bun.file(join(base, 'services.yaml')).text()).toContain('kind: Service');
    // Two generated paths that are one inode: refused before any write, as two symlinked are.
    const twin = appRoot();
    const twinBase = join(twin, KUSTOMIZE_DEFAULT_DIR, 'base');
    mkdirSync(twinBase, { recursive: true });
    writeFileSync(join(twinBase, 'deployments.yaml'), 'old\n');
    linkSync(join(twinBase, 'deployments.yaml'), join(twinBase, 'services.yaml'));
    const refused = await run(IMAGE, twin).then(
      () => expect.unreachable('two generated names on one inode were both written'),
      (error: unknown) => (isUltimateError(error) ? error.code : error),
    );
    expect(refused).toBe('X_SCAFFOLD_PATH_ESCAPE');
    expect(await Bun.file(join(twinBase, 'deployments.yaml')).text()).toBe('old\n');
    // And no temp file is left beside a written one.
    const left = readdirSync(base).filter((name) => !name.endsWith('.yaml'));
    expect(left).toEqual([]);
  });

  test('setPairs keeps only the --set words of a helm argv, in order', () => {
    expect(setPairs(['helm', 'upgrade', '--set', 'a=1', '--wait', '--set-string', 'b=x'])).toEqual([
      '--set',
      'a=1',
      '--set-string',
      'b=x',
    ]);
  });

  test.skipIf(Bun.which('kustomize') === null)(
    'kustomize builds the overlay it wrote',
    async () => {
      const root = appRoot();
      await run([...IMAGE, '--namespace', 'prod'], root);
      const built = Bun.spawnSync(
        [
          String(Bun.which('kustomize')),
          'build',
          join(root, KUSTOMIZE_DEFAULT_DIR, 'overlays', 'production'),
        ],
        { timeout: 60_000 },
      );
      expect({ code: built.exitCode, stderr: built.stderr.toString() }).toEqual({
        code: 0,
        stderr: '',
      });
      const docs: unknown = Bun.YAML.parse(built.stdout.toString());
      const all = Array.isArray(docs) ? docs : [docs];
      expect(all.map((doc) => at(doc, 'metadata', 'namespace'))).toEqual(all.map(() => 'prod'));
      // Per role a Deployment, a Service and a NetworkPolicy; the migrate Job and its own policy.
      expect(all.length).toBe(11);
    },
  );
});
