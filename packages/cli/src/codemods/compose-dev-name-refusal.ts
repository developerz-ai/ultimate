// What compose-dev-name says instead of renaming a dev project docker still holds data under: the
// code, why the rename would strand it, and the exact commands (docs/changelog/32.0.1.md's steps,
// with this app's names) that move the data and add the name by hand — printed only for a stack
// this checkout started; a valid `name:` of the app's own is never touched again.

import { UltimateError } from '@ultimat3/core';
import { quoteArg } from '../shell-quote';
import type { CodemodSkip } from './codemod';
import type { HeldVolume, OldDevStack, StackOwner } from './compose-dev-name-stack';
import { DEV_COMPOSE_PATH, OLD_DEV_PROJECT } from './compose-dev-name-stack';

type Held = Extract<OldDevStack, { kind: 'held' }>;

const OLD = `docker compose -p ${OLD_DEV_PROJECT} -f ${DEV_COMPOSE_PATH}`;
const NEW = `docker compose -f ${DEV_COMPOSE_PATH}`;
const DUMP = 'dev-dump-private';

const listed = (items: readonly string[]): string =>
  items.length === 0 ? 'none' : items.join(', ');

/**
 * Run in alpine as `sh -c <this> sh <from> <to> <volume>`: copies only into an empty volume, so a
 * destination that already holds data is never merged into or overwritten.
 */
export const COPY_INTO_EMPTY =
  'if [ -n "$(ls -A "$2")" ]; then echo "$3 already holds data: back it up and empty it, or keep it and skip this copy" >&2; exit 1; fi; cp -a "$1"/. "$2"/';

const copyStep = (volume: HeldVolume, project: string): string => {
  const to = `${project}_${volume.key}`;
  return `docker run --rm -v ${quoteArg(`${volume.name}:/from`)} -v ${quoteArg(`${to}:/to`)} alpine sh -c ${quoteArg(COPY_INTO_EMPTY)} sh /from /to ${quoteArg(to)}`;
};

/**
 * Run in the db container as `sh -c <this>`, the dump on stdin: restored in full into a throwaway
 * database, stopping at the first error. `pg_restore --list` reads only the table of contents a
 * custom dump starts with, so a dump cut short in its data passed it; a full restore does not.
 * The scratch database is named afresh per run (a random suffix) and never dropped first: CREATE
 * fails on a name already there, and only the database this run created is dropped.
 */
export const DUMP_CHECK =
  'db="x_dump_check_$(tr -d - < /proc/sys/kernel/random/uuid)" && createdb -U postgres "$db" || exit 1; pg_restore -U postgres --exit-on-error --no-owner -d "$db"; ok=$?; dropdb -U postgres "$db"; exit $ok';

/**
 * The dump, proven by DUMP_CHECK, then `down` — one `&&` chain, so a failed dump, one that does not
 * restore, or a dump directory already there stops it before the container holding the anonymous
 * Postgres volume is removed.
 */
const dumpThenDown = (): string =>
  `(umask 077; mkdir ${DUMP} && ${OLD} exec -T db sh -c 'test -n "$POSTGRES_DB" && exec pg_dump -U postgres -Fc --dbname="$POSTGRES_DB"' > ${DUMP}/dev.dump.tmp && ${OLD} exec -T db sh -c ${quoteArg(DUMP_CHECK)} < ${DUMP}/dev.dump.tmp && mv ${DUMP}/dev.dump.tmp ${DUMP}/dev.dump) && ${OLD} down   # never -v: the volumes are the data`;

/** The 32.0.1 move, in order, with this app's project and volume names. */
export function migrationSteps(held: Held, project: string): string {
  const db = held.containers.some((container) => container.service === 'db');
  return [
    '# 1. stop the app and every database writer; keep them stopped until the restore succeeds',
    ...(db
      ? [
          `# ${DUMP}/ must not exist yet; down runs only once the dump is written and restores in full`,
          `${OLD} start db`,
          dumpThenDown(),
        ]
      : [`${OLD} down   # never -v: the volumes are the data`]),
    `# 2. add the name by hand, above services: — x upgrade leaves a valid name of the app's own alone`,
    `name: ${project}`,
    '# 3. copy each volume into the new project; a destination already holding data is refused',
    ...held.volumes.map((volume) => copyStep(volume, project)),
    ...(db
      ? [
          `${NEW} up -d --wait --no-deps db`,
          `${NEW} exec -T db sh -c 'test -n "$POSTGRES_DB" && exec pg_restore -U postgres -d "$POSTGRES_DB" --clean --if-exists' < ${DUMP}/dev.dump`,
        ]
      : []),
    `${NEW} up -d --wait`,
  ].join('\n');
}

/** A stack another checkout started, or one no container places: whose to ask, never the move. */
function withheldSteps(owner: Exclude<StackOwner, { kind: 'this' }>, project: string): string {
  return [
    ...(owner.kind === 'other'
      ? [`# in ${owner.dirs.join(', ')}: x upgrade codemods prints the move there`]
      : [
          "# the data is this app's: create the old containers from here (nothing starts), then rerun x upgrade codemods",
          `${OLD} create`,
        ]),
    "# none of it is this app's: add the name by hand, above services:",
    `name: ${project}`,
  ].join('\n');
}

const ownership = (owner: StackOwner): string =>
  owner.kind === 'this'
    ? 'Run the commands below to move it and add the name'
    : owner.kind === 'other'
      ? `Its containers were started from ${owner.dirs.join(', ')}, not this checkout, so no command that stops or copies them is printed here: run x upgrade codemods there first, then rerun it here`
      : `No container says which checkout made it (every unnamed dev stack on this machine was ${OLD_DEV_PROJECT}), so no command that stops or copies it is printed: the commands below claim it for this app, or name this app without it`;

/** The fix for a stack another checkout owns, or none places: whose it is, never `down -v`. */
const UNOWNED_FIX =
  "docker ps -a --filter label=com.docker.compose.project=docker --format '{{.Names}} {{.Label \"com.docker.compose.project.working_dir\"}}'   # whose the old stack is: run x upgrade codemods in that checkout first, then rerun it here; if none of it is this app's, add name: <app>-dev above services: in docker/docker-compose.dev.yml by hand";

/**
 * The refusal itself: the skip below carries its code and cause, so the code is thrown where read.
 * `down -v` is offered only for a stack this checkout owns: another's volumes may be the same ones.
 */
export class DevVolumesOrphanedError extends UltimateError {
  constructor(input: { readonly cause: string; readonly owned: boolean }) {
    super({
      code: 'X_UPGRADE_DEV_VOLUMES_ORPHANED',
      cause: input.cause,
      fix: input.owned
        ? 'docker volume ls --filter label=com.docker.compose.project=docker; docker ps -a --filter label=com.docker.compose.project=docker   # keep the data: run the dump, down, name:, copy and restore commands the compose-dev-name skip printed (docs/changelog/32.0.1.md) — the name: <app>-dev line you add by hand is never touched again; data nobody needs: docker compose -p docker -f docker/docker-compose.dev.yml down -v, then rerun x upgrade codemods'
        : UNOWNED_FIX,
    });
  }
}

export function orphanedSkip(held: Held, project: string): CodemodSkip {
  const owned = held.owner.kind === 'this';
  const refused = new DevVolumesOrphanedError({
    cause: `docker still holds the dev stack under the old project ${OLD_DEV_PROJECT} (volumes: ${listed(held.volumes.map((volume) => volume.name))}; containers: ${listed(held.containers.map((container) => container.name))} — Postgres keeps its data in the db container's anonymous volume). Named ${project}, the next up would start on empty volumes and leave that data unreferenced, so no name was inserted. ${ownership(held.owner)}${owned ? `; data nobody needs: ${OLD} down -v, then rerun x upgrade codemods` : ''}`,
    owned,
  });
  return {
    path: DEV_COMPOSE_PATH,
    reason: `${refused.code}: ${refused.cause}`,
    diff:
      held.owner.kind === 'this'
        ? migrationSteps(held, project)
        : withheldSteps(held.owner, project),
  };
}

/** Docker is installed and did not answer: nothing is renamed on a guess. */
export function unknownSkip(detail: string, project: string): CodemodSkip {
  return {
    path: DEV_COMPOSE_PATH,
    reason: `docker did not say what it holds under the old dev project ${OLD_DEV_PROJECT} (${detail}), and renaming it to ${project} would strand any data there: start docker (docker info answers), then rerun x upgrade codemods — or, with no dev data to keep, add the line below above services: by hand`,
    diff: `+name: ${project}`,
  };
}
