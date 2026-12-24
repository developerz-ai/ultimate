// One responsibility: a scaffolded app's test services end with the test that scaffolded it. The
// app's gate leaves its stack up on purpose — the next run reuses it (`verify-services.ts`) — and a
// test's app has no next run. Only that one app's compose project, by its exact name.

import { expect } from 'bun:test';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import type { ExecResult } from '../src/exec';
import { exec, execOutput } from '../src/exec';
import { names } from '../src/templates/naming';
import { TEST_COMPOSE_PATH, testProjectName } from '../src/templates/scaffold-test-services';
import { killTagged, STEP_TAG_ENV } from '../src/verify-deadline';
import { SERVICES_STOP } from '../src/verify-services-stack';

/** What `stop` may take, for the hook's own deadline: a stack in RAM went in 1.5 s, measured. */
export const SERVICES_STOP_MS = 60_000;

export interface ScaffoldServices {
  /** Overlay it on every command run in the app: what `stop` finds an abandoned gate by. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** End what still runs in the app, stop its stack, and prove that nothing of it is left. */
  stop(root: string): Promise<void>;
}

/** The one thing asked of Docker up front: with no daemon, no gate can have started a stack. */
const dockerAnswers = (): boolean =>
  Bun.which('docker') !== null &&
  Bun.spawnSync(['docker', 'info'], { stdout: 'ignore', stderr: 'ignore', timeout: 20_000 })
    .exitCode === 0;

/** The services of the app `x new <app>` writes. Make it before the first command that runs there. */
export function scaffoldServices(app: string): ScaffoldServices {
  const answers = dockerAnswers();
  const tag = `scaffold-${crypto.randomUUID()}`;
  const outer = Bun.env[STEP_TAG_ENV];
  const env = {
    // Beside the gate's own tag, never instead of it: the gate must still find these processes too.
    [STEP_TAG_ENV]: outer === undefined ? tag : `${outer} ${tag}`,
    // A project name in the caller's shell would win over the file's, for `up` and for `down`.
    COMPOSE_PROJECT_NAME: undefined,
  };
  const run = async (cwd: string, command: readonly string[]): Promise<ExecResult> => {
    const done = await exec(command, { cwd, env });
    if (!done.ok) expect.unreachable(`${command.join(' ')}: ${execOutput(done)}`);
    return done;
  };
  const lines = async (root: string, args: readonly string[]): Promise<readonly string[]> =>
    (await run(root, ['docker', ...args])).stdout.split(/[\n,]/).filter((line) => line !== '');

  return {
    env,
    async stop(root) {
      // First, or a gate its test ran out of time on brings the stack up again behind the `down`.
      await killTagged(tag);
      const config = Bun.file(join(root, TEST_COMPOSE_PATH));
      if (!answers || !(await config.exists())) return;
      const project = /^name: (\S+)$/m.exec(await config.text())?.[1];
      // The name `x new` derives from this very folder, or somebody else's stack is what stops.
      expect(project).toBe(testProjectName(names(app), root));

      const mine = ['--filter', `label=com.docker.compose.project=${String(project)}`];
      const containers = ['ps', '--all', '--no-trunc', ...mine, '--format'];
      // A volume an image declares carries no project label: its container is what names it.
      const mounted = await lines(root, [...containers, '{{.Mounts}}']);
      await run(root, SERVICES_STOP);
      const volumes = new Set(await lines(root, ['volume', 'ls', '--quiet']));
      expect([
        ...(await lines(root, [...containers, '{{.Names}}'])),
        ...(await lines(root, ['network', 'ls', ...mine, '--format', '{{.Name}}'])),
        ...(await lines(root, ['volume', 'ls', ...mine, '--quiet'])),
        ...mounted.filter((name) => volumes.has(name)),
      ]).toEqual([]);
    },
  };
}
