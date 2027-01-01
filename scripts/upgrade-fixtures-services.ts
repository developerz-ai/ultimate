// One fixture's test services end with the fixture. The hop's gate leaves the app's stack up on
// purpose, for the next run to reuse, and a fixture's app has no next run: its directory goes, and
// its containers and network would stay. Left behind often enough, the networks use up every
// address pool Docker has, and no stack on the machine starts.

// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { TEST_COMPOSE_PATH } from '../packages/cli/src/templates/scaffold-test-services';
import { SERVICES_STOP } from '../packages/cli/src/verify-services-stack';
import { run } from './lib/run';

/**
 * Stops the stack of the app in `dir`, by the compose file the app carries; call it before the
 * directory is removed. Answers what to tell the caller when it could not, and never throws: the
 * fixture's verdict stands either way.
 */
export async function stopFixtureServices(
  dir: string,
  env: Readonly<Record<string, string>>,
  docker = 'docker',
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
