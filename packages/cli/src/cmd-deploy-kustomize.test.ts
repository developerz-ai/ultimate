// `x deploy --method kustomize` writes a base + overlay from the helm path's own facts: the app's
// `docker/helm/values.yaml` when it has one, `app.config.ts`'s drain through the same `--set`,
// and the same image refusals. Where `kustomize` is on PATH the overlay is built for real.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp, recursive remove or symlink; these fixtures are synchronous.
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
        apply:
          'kubectl delete job -n prod -l app.kubernetes.io/instance=shop,app.kubernetes.io/component=migrate --ignore-not-found && kubectl apply -k docker/kustomize/overlays/production',
      },
    });
    const overlay = await objects(
      root,
      `${KUSTOMIZE_DEFAULT_DIR}/overlays/production/kustomization.yaml`,
    );
    expect(overlay[0]).toMatchObject({ resources: ['../../base'], namespace: 'prod' });
    const base = await objects(root, `${KUSTOMIZE_DEFAULT_DIR}/base/kustomization.yaml`);
    expect(at(base[0], 'resources')).toEqual([
      'deployments.yaml',
      'services.yaml',
      'migrate-job.yaml',
      'networkpolicies.yaml',
    ]);
    expect(
      at(await byName(root, 'shop-web'), 'spec', 'template', 'spec', 'containers', 0, 'image'),
    ).toBe('ghcr.io/o/shop:1.2');
  });

  test('the apply line deletes the last migrate Job first, so every apply — a rollback too — migrates', async () => {
    const root = appRoot();
    const result = await run(IMAGE, root);
    expect(result.data).toMatchObject({
      apply:
        'kubectl delete job -l app.kubernetes.io/instance=shop,app.kubernetes.io/component=migrate --ignore-not-found && kubectl apply -k docker/kustomize/overlays/production',
    });
    // The selector is the Job's own labels: it deletes that Job and nothing else.
    const [job] = await objects(root, `${KUSTOMIZE_DEFAULT_DIR}/base/migrate-job.yaml`);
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
    });
  });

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

  test('the helm path`s refusals hold: a digest image, a --timeout nothing waits on', async () => {
    const root = appRoot();
    const code = (pending: Promise<unknown>) =>
      pending.then(
        () => expect.unreachable('accepted what it must refuse'),
        (error: unknown) => (isUltimateError(error) ? error.code : error),
      );
    expect(await code(run(['--image', 'ghcr.io/o/shop@sha256:abc'], root))).toBe('X_CLI_BAD_FLAG');
    expect(await code(run([...IMAGE, '--timeout', '5m'], root))).toBe('X_CLI_BAD_FLAG');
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
      expect(all.length).toBe(10);
    },
  );
});
