// The worker preStop check: what the framework emits and `x retire --wait` are clean, an inline
// signal somebody wrote and a retire that does not wait are warnings, and no other role, image or
// kind of hook is judged.

import { describe, expect, test } from 'bun:test';
import { appContainers } from './deploy-manifests';
import { PRESTOP_CODE, preStopFinding } from './deploy-prestop';
import { workerPreStop } from './templates/scaffold-kustomize-objects';

const IMAGE = 'ghcr.io/o/shop:1.2';
const BIN = 'node_modules/@ultimat3/cli/src/bin.ts';

/** The findings on one Deployment of `role` whose container stops with `preStop`. */
const findings = (preStop: unknown, role = 'worker') =>
  appContainers([
    {
      at: 'k8s/worker.yaml',
      doc: {
        kind: 'Deployment',
        metadata: { name: `shop-${role}` },
        spec: {
          template: {
            spec: {
              containers: [
                {
                  name: role,
                  image: IMAGE,
                  env: [{ name: 'ROLE', value: role }],
                  lifecycle: { preStop },
                },
              ],
            },
          },
        },
      },
    },
  ]).app.flatMap((container) => preStopFinding(container) ?? []);
const exec = (...command: string[]) => ({ exec: { command } });

describe('unit · a worker preStop the framework provides is clean', () => {
  test('the emitted retire loop, at any bound', () => {
    for (const seconds of [1, 90, 3600, 86_400]) {
      expect(findings(exec(...workerPreStop(seconds)))).toEqual([]);
    }
  });

  test('x retire --wait, in every spelling an image runs it', () => {
    for (const command of [
      ['bun', BIN, 'retire', '--wait', '--timeout', '3600s', '--json'],
      ['x', 'retire', '--wait'],
      ['bun', 'run', 'x', '--', 'retire', '--timeout', '2h', '--wait'],
      ['sh', '-c', `exec bun ${BIN} retire --wait`],
    ]) {
      expect(findings(exec(...command))).toEqual([]);
    }
  });

  test('a hook that signals nothing, or none at all, is the app`s own', () => {
    for (const preStop of [
      undefined,
      { sleep: { seconds: 5 } },
      { httpGet: { path: '/drain', port: 9090 } },
      exec('sleep', '10'),
      exec('sh', '-c', 'echo stopping; ./deregister.sh'),
      exec(),
    ]) {
      expect(findings(preStop)).toEqual([]);
    }
  });
});

describe('unit · a worker preStop written by hand is a warning', () => {
  test('an inline signal, in bun or a shell', () => {
    const inline = "process.kill(1, 'SIGUSR2'); await Bun.sleep(30_000)";
    for (const command of [
      ['bun', '-e', inline],
      // The loops earlier charts wrote: one signal, or no bound. Not today's, so not clean.
      [
        'bun',
        '-e',
        "process.kill(1, 'SIGUSR2'); for (;;) { try { process.kill(1, 0); } catch { break; } await Bun.sleep(1000); }",
      ],
      // Today's loop with one number changed inside it is somebody's edit.
      ['bun', '-e', String(workerPreStop(3600)[2]).replace('n % 5', 'n % 50')],
      ['sh', '-c', 'kill -USR2 1; sleep 30'],
      ['/bin/sh', '-c', 'pkill -SIGUSR2 bun'],
    ]) {
      const [finding, ...rest] = findings(exec(...command));
      expect(rest).toEqual([]);
      expect(finding).toMatchObject({
        code: PRESTOP_CODE,
        at: 'k8s/worker.yaml',
        meta: { object: 'Deployment/shop-worker', container: 'worker', hook: 'preStop' },
      });
      expect(finding?.fix.startsWith('x deploy --method kustomize --image "$IMAGE" --json')).toBe(
        true,
      );
      expect(finding?.fix).toContain(`"bun", "${BIN}", "retire", "--wait"`);
      // The command is the app's text: named by what it does, never echoed into the cause.
      expect(finding?.cause).not.toContain('Bun.sleep');
    }
  });

  test('x retire with no --wait returns at once, so the SIGTERM lands on the held jobs', () => {
    const [finding] = findings(exec('bun', BIN, 'retire', '--json'));
    expect(finding?.code).toBe(PRESTOP_CODE);
    expect(finding?.cause).toContain('without --wait');
  });

  test('only a worker retires: the same hook on another role is not judged', () => {
    const inline = exec('sh', '-c', 'kill -USR2 1');
    expect(findings(inline)).toHaveLength(1);
    for (const role of ['web', 'sync', 'scheduler', 'replicator']) {
      expect(findings(inline, role)).toEqual([]);
    }
  });
});
