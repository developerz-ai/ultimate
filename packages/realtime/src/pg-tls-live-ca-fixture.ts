// Where the live TLS test finds the CA the shared `postgres-tls` container's certificate chains
// to: a relative `TEST_TLS_ROOT_CERT`, resolved against the checkout that started that container.

// The one shared container mounts the `docker/.tls` of whichever checkout started it, so a path
// read relative to another worktree named a CA that never signed the server's certificate. The
// container's compose working directory says whose `docker/` it mounts. Only a RUNNING container
// that publishes the port the test dials is that server; otherwise (CI, which starts the stack in
// its own checkout, or a standalone server of the operator's) the path is read as written.

// why: Bun ships no path API; the CA path is joined onto the stack's project root.
import { dirname, isAbsolute, join } from 'node:path';

/** The container the shared stack's TLS server runs as: compose project `ultimate-test`. */
export const TLS_CONTAINER = 'ultimate-test-postgres-tls-1';

/** The compose label that names the directory the stack was started from (its `docker/`). */
const WORKING_DIR_LABEL = 'com.docker.compose.project.working_dir';

/** Running state, compose directory and every published host port, `|`-separated. */
export const INSPECT_FORMAT =
  `{{.State.Running}}|{{index .Config.Labels "${WORKING_DIR_LABEL}"}}|` +
  '{{range $p, $b := .NetworkSettings.Ports}}{{range $b}}{{.HostPort}} {{end}}{{end}}';

/** One finished `docker inspect`: what the resolver reads of it. */
export interface InspectResult {
  readonly exitCode: number;
  readonly stdout: string;
}

/** Runs an argv; a test hands in its own. */
export type Inspect = (argv: readonly string[]) => InspectResult;

/** The real one: a bounded child, its stdout read whole. A spawn that cannot start throws. */
export const spawnInspect: Inspect = (argv) => {
  const run = Bun.spawnSync([...argv], { stdout: 'pipe', stderr: 'ignore', timeout: 5_000 });
  return { exitCode: run.exitCode ?? 1, stdout: run.stdout.toString() };
};

/**
 * `raw` resolved against the project root of the container's compose directory, or `raw` itself:
 * absolute already, or no container that is this server.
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
 * The TLS container's compose working directory when it is running and publishes the port `url`
 * dials; `undefined` otherwise. A machine with no `docker` binary throws from the spawn, which
 * reads the same: the path is then used as written.
 */
export function runningComposeWorkingDir(
  url: string | undefined,
  inspect: Inspect = spawnInspect,
): string | undefined {
  const port = portOf(url);
  if (port === undefined) return undefined;
  let run: InspectResult;
  try {
    run = inspect(['docker', 'inspect', TLS_CONTAINER, '--format', INSPECT_FORMAT]);
  } catch {
    return undefined;
  }
  if (run.exitCode !== 0) return undefined;
  const [running, dir, ports] = run.stdout.trim().split('|');
  if (running !== 'true' || dir === undefined || dir === '') return undefined;
  const published = (ports ?? '').split(' ').filter((entry) => entry !== '');
  return published.includes(port) ? dir : undefined;
}

/** The port a Postgres URL dials, its default when it names none; `undefined` when unreadable. */
const portOf = (url: string | undefined): string | undefined => {
  if (url === undefined || url === '' || !URL.canParse(url)) return undefined;
  return new URL(url).port || '5432';
};
