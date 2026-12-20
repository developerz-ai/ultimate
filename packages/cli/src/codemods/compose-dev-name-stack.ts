// What docker still holds under the dev project's OLD name (`docker`), asked through the Runner
// before compose-dev-name renames it: named volumes carry the project label, Postgres's data sits
// in the db container's anonymous volume, and each container names the checkout that started it —
// so the move is printed only for a stack this app owns.

import { dirname, resolve } from 'node:path'; // why: Bun has no path module of its own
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

export interface HeldContainer {
  /** The container, e.g. `docker-db-1`. */
  readonly name: string;
  /** Its compose service, e.g. `db`: only a held `db` has a Postgres to dump. */
  readonly service: string;
  /** The compose project directory that started it, `''` when the label is missing. */
  readonly workingDir: string;
}

/**
 * Whose stack it is. `this`: every container was started from this app's `docker/`. `other`: a
 * container was started from another checkout (`dirs`). `unknown`: no container says — volumes
 * carry no directory, and every unnamed dev stack on the machine was the one project.
 */
export type StackOwner =
  | { readonly kind: 'this' }
  | { readonly kind: 'other'; readonly dirs: readonly string[] }
  | { readonly kind: 'unknown' };

export type OldDevStack =
  /** Nothing under the old name, or no docker on this machine to hold any. */
  | { readonly kind: 'empty' }
  | {
      readonly kind: 'held';
      readonly volumes: readonly HeldVolume[];
      readonly containers: readonly HeldContainer[];
      readonly owner: StackOwner;
    }
  /** docker is installed and did not answer (its daemon stopped): what it holds is unknown. */
  | { readonly kind: 'unknown'; readonly detail: string };

const lines = (text: string): readonly string[] =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');

/** Whose the containers are, judged against this app's compose project directory. */
export function stackOwner(containers: readonly HeldContainer[], ownDir: string): StackOwner {
  const dirs = [...new Set(containers.map((container) => container.workingDir))];
  if (dirs.length === 0 || dirs.includes('')) return { kind: 'unknown' };

  const others = dirs.filter((dir) => resolve(dir) !== ownDir);
  return others.length === 0 ? { kind: 'this' } : { kind: 'other', dirs: others };
}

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
    containers = await ask([
      'ps',
      '--all',
      '--filter',
      filter,
      '--format',
      '{{.Names}}\t{{.Label "com.docker.compose.service"}}\t{{.Label "com.docker.compose.project.working_dir"}}',
    ]);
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
    containers: lines(containers.stdout).map((line) => {
      const [name = line, service = '', workingDir = ''] = line.split('\t');
      return { name, service, workingDir };
    }),
  };
  if (held.volumes.length === 0 && held.containers.length === 0) return { kind: 'empty' };
  const ownDir = resolve(cwd, dirname(DEV_COMPOSE_PATH));
  return { kind: 'held', ...held, owner: stackOwner(held.containers, ownDir) };
}
