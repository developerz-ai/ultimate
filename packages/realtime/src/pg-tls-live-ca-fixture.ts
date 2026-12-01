// Where the live TLS test finds the CA the shared `postgres-tls` container's certificate chains
// to. `TEST_TLS_ROOT_CERT` is a path relative to the checkout (`docker/.tls/ca.crt`), and the one
// shared container mounts the `docker/.tls` of whichever checkout started it. Read as written from
// another worktree it named that worktree's own CA, and a CA that never signed the server's
// certificate fails verification. The running container's compose working directory says whose
// `docker/` it mounts, so a relative path resolves against that project's root, the same from any
// worktree. No such container (CI, which starts the stack in its own checkout) leaves it as written.

// why: Bun ships no path API; the CA path is joined onto the stack's project root.
import { dirname, isAbsolute, join } from 'node:path';

/** The container the shared stack's TLS server runs as: compose project `ultimate-test`. */
export const TLS_CONTAINER = 'ultimate-test-postgres-tls-1';

/** The compose label that names the directory the stack was started from (its `docker/`). */
const WORKING_DIR_LABEL = 'com.docker.compose.project.working_dir';

/** One finished `docker inspect`: what the resolver reads of it. */
export interface InspectResult {
  readonly exitCode: number;
  readonly stdout: string;
}

/** Runs `docker` with the given arguments; a test hands in its own. */
export type Inspect = (argv: readonly string[]) => InspectResult;

const dockerInspect: Inspect = (argv) => {
  const run = Bun.spawnSync([...argv], { stdout: 'pipe', stderr: 'ignore', timeout: 5_000 });
  return { exitCode: run.exitCode ?? 1, stdout: run.stdout.toString() };
};

/**
 * `raw` resolved against the project root of the container's compose directory, or `raw` itself:
 * absolute already, or nothing running.
 */
export function resolveRootCert(
  raw: string | undefined,
  composeWorkingDir: string | undefined,
): string | undefined {
  if (raw === undefined || raw === '' || isAbsolute(raw)) return raw;
  if (composeWorkingDir === undefined || composeWorkingDir === '') return raw;
  return join(dirname(composeWorkingDir), raw);
}

/**
 * The running TLS container's compose working directory, `undefined` when it is not running. A
 * machine with no `docker` binary at all throws from the spawn, which reads the same: the path is
 * then used as written, as on CI.
 */
export function runningComposeWorkingDir(inspect: Inspect = dockerInspect): string | undefined {
  let run: InspectResult;
  try {
    run = inspect([
      'docker',
      'inspect',
      TLS_CONTAINER,
      '--format',
      `{{index .Config.Labels "${WORKING_DIR_LABEL}"}}`,
    ]);
  } catch {
    return undefined;
  }
  if (run.exitCode !== 0) return undefined;
  const dir = run.stdout.trim();
  return dir === '' ? undefined : dir;
}
