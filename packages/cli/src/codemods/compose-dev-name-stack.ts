// What docker still holds under the dev compose project's OLD name, asked through the injected
// Runner before compose-dev-name renames it: a named project starts on fresh volumes, so data left
// under `docker` would sit unreferenced. Named volumes carry the project label; Postgres keeps its
// data in an anonymous volume, which only the container holding it names.

import { isUltimateError, renderThrowable } from '@ultimat3/core';
import type { ExecResult, Runner } from '../exec';
import { execOutput } from '../exec';

export const DEV_COMPOSE_PATH = 'docker/docker-compose.dev.yml';

/** Compose's name for an unnamed project: the compose file's directory, `docker/` in every app. */
export const OLD_DEV_PROJECT = 'docker';

export interface HeldVolume {
  /** The docker volume, e.g. `docker_s3bucket`. */
  readonly name: string;
  /** The compose file's key for it, e.g. `s3bucket`: the new project's volume is `<project>_<key>`. */
  readonly key: string;
}

export type OldDevStack =
  /** Nothing under the old name, or no docker on this machine to hold any. */
  | { readonly kind: 'empty' }
  | {
      readonly kind: 'held';
      readonly volumes: readonly HeldVolume[];
      readonly containers: readonly string[];
    }
  /** docker is installed and did not answer (its daemon stopped): what it holds is unknown. */
  | { readonly kind: 'unknown'; readonly detail: string };

const lines = (text: string): readonly string[] =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');

/** The old project's volumes and containers, read-only: a dry run asks the same. */
export async function oldDevStack(
  runner: Runner,
  cwd: string,
  project = OLD_DEV_PROJECT,
): Promise<OldDevStack> {
  const filter = `label=com.docker.compose.project=${project}`;
  const ask = (command: readonly string[]) => runner(['docker', ...command], { cwd });
  let volumes: ExecResult;
  let containers: ExecResult;
  try {
    volumes = await ask([
      'volume',
      'ls',
      '--filter',
      filter,
      '--format',
      '{{.Name}}\t{{.Label "com.docker.compose.volume"}}',
    ]);
    containers = await ask(['ps', '--all', '--filter', filter, '--format', '{{.Names}}']);
  } catch (error) {
    // `exec` codes a program it cannot spawn X_CLI_UNEXPECTED: no docker, so no volume to strand.
    if (isUltimateError(error) && error.code === 'X_CLI_UNEXPECTED') return { kind: 'empty' };
    return { kind: 'unknown', detail: renderThrowable(error) };
  }
  const failed = [volumes, containers].find((result) => !result.ok);
  if (failed !== undefined) {
    return { kind: 'unknown', detail: execOutput(failed) || `exit ${failed.code}` };
  }
  const held = {
    volumes: lines(volumes.stdout).map((line) => {
      const [name = line, key = ''] = line.split('\t');
      return { name, key: key === '' ? name.replace(`${project}_`, '') : key };
    }),
    containers: lines(containers.stdout),
  };
  return held.volumes.length === 0 && held.containers.length === 0
    ? { kind: 'empty' }
    : { kind: 'held', ...held };
}
