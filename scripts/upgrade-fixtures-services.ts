// One fixture's test services end with the fixture. The hop's gate leaves the app's stack up on
// purpose, for the next run to reuse, and a fixture's app has no next run: its directory goes, and
// its containers and network would stay. Left behind often enough, the networks use up every
// address pool Docker has, and no stack on the machine starts.

// why: Bun has no recursive remove.
import { rmSync } from 'node:fs';
// why: Bun exposes no path-join or dirname primitive.
import { dirname, join } from 'node:path';
import { TEST_COMPOSE_PATH } from '../packages/cli/src/templates/scaffold-test-services';
import { SERVICES_STOP } from '../packages/cli/src/verify-services-stack';
import { run } from './lib/run';

/** Stops the stack by the compose file the app in `dir` carries; answers what to say when it could not. */
async function stopServices(
  dir: string,
  env: Readonly<Record<string, string>>,
  docker: string,
): Promise<string | undefined> {
  const [, ...args] = SERVICES_STOP;
  const command = [docker, ...args];
  // No compose file: the scaffold was never built. No docker: no gate can have started a stack.
  if (!(await Bun.file(join(dir, TEST_COMPOSE_PATH)).exists())) return undefined;
  if (Bun.which(docker) === null) return undefined;
  const result = await run(command, { cwd: dir, env });
  return result.ok
    ? undefined
    : `the test stack of ${dir} may still run: \`${command.join(' ')}\` exited ${String(result.code)}: ${result.output.slice(-400)}`;
}

/**
 * Removes the fixture whose app is in `dir`: its stack first, while the compose file that names it is
 * still there, then its work tree. Answers what to tell the caller when the stack would not stop; the
 * tree goes and the fixture's verdict stands either way.
 */
export async function removeFixture(
  dir: string,
  env: Readonly<Record<string, string>>,
  docker = 'docker',
): Promise<string | undefined> {
  const left = await stopServices(dir, env, docker);
  rmSync(dirname(dir), { recursive: true, force: true });
  return left;
}
