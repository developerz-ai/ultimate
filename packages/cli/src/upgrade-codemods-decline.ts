// `x upgrade codemods --decline <id> --why <reason>`: writes the `codemodsDeclined` rows that settle
// codemod `id` for this app — one per file it would change, each with the offer it declines — so a
// decline is one command and never a hand-computed hash (#1771).

// why: Bun ships no path joiner.
import { join } from 'node:path';
import { isJsonObject } from '@ultimat3/core';
import type { Codemod } from './codemods/codemod';
import { fsCodemodApp } from './codemods/engine-fs';
import { BadFlagError } from './errors';
import { quoteArg } from './shell-quote';
import type { DeclinedRow } from './upgrade-codemods-declined';
import {
  CODEMODS_DECLINED_FIELD,
  declining,
  offersOf,
  readDeclined,
} from './upgrade-codemods-declined';
import { acquireUpgradeLock } from './upgrade-lock';
import { parseJson } from './upgrade-registry';
import { VERIFY_FLOOR_FILE } from './verify-floor';

const COMMAND = 'upgrade codemods';

const LISTED =
  'x upgrade codemods --from 0.0.0 --dry-run --json   # lists the codemods still owed, by id';

/**
 * Rows written for codemod `id`: its last offer may change once the rows land, when the file it
 * edits is `x.verify.json` itself, so the offers are read again until they hold still.
 */
const ROUNDS = 3;

export async function declineCodemod(input: {
  readonly root: string;
  readonly codemods: readonly Codemod[];
  readonly id: string;
  readonly why: string;
  readonly to: string;
  /** Compute and return the rows; write nothing. */
  readonly dryRun?: boolean;
}): Promise<readonly DeclinedRow[]> {
  const { root, codemods, id, to } = input;
  const why = input.why.trim();
  if (!codemods.some((codemod) => codemod.id === id)) {
    throw new BadFlagError({
      flag: 'decline',
      command: COMMAND,
      reason: `"${id}" is no codemod this CLI holds`,
      fix: LISTED,
    });
  }
  if (why === '') {
    throw new BadFlagError({
      flag: 'why',
      command: COMMAND,
      reason: 'a decline states why the app keeps its own version; the row is reviewed with it',
      fix: `x upgrade codemods --decline ${quoteArg(id)} --why "<the reason the app keeps its own>" --json`,
    });
  }
  // The hop's own lock: a decline and a hop (or two declines) never rewrite x.verify.json over
  // each other's read of it. A dry run writes nothing, so it waits for no one.
  const unlock = input.dryRun === true ? () => undefined : await acquireUpgradeLock(root);
  try {
    return await settle({ root, codemods, id, why, to, dryRun: input.dryRun === true });
  } finally {
    unlock();
  }
}

const READ_ROWS = `bun --print "JSON.stringify(JSON.parse(await Bun.file('${VERIFY_FLOOR_FILE}').text()).${CODEMODS_DECLINED_FIELD}, null, 2)"   # repair or remove the rows named, then decline again`;

/** The rows for `id`, computed and (unless a dry run) written until they hold still. */
async function settle(input: {
  readonly root: string;
  readonly codemods: readonly Codemod[];
  readonly id: string;
  readonly why: string;
  readonly to: string;
  readonly dryRun: boolean;
}): Promise<readonly DeclinedRow[]> {
  const { root, codemods, id, why, to, dryRun } = input;
  const file = Bun.file(join(root, VERIFY_FLOOR_FILE));
  const app = fsCodemodApp(root);
  let rows: readonly DeclinedRow[] = [];
  for (let round = 0; round < ROUNDS; round += 1) {
    const text = (await file.exists()) ? await file.text() : undefined;
    const payload = text === undefined ? { steps: [] } : parseJson(text);
    if (!isJsonObject(payload)) {
      throw new BadFlagError({
        flag: 'decline',
        command: COMMAND,
        reason: `${VERIFY_FLOOR_FILE} is not a JSON object, so no row can be written to it`,
        fix: 'x verify --json   # the floor reader names what is wrong with x.verify.json',
      });
    }
    const read = readDeclined(text);
    // A rewrite keeps only the rows it can read: a malformed one would be dropped unseen.
    if (read.problems.length > 0) {
      throw new BadFlagError({
        flag: 'decline',
        command: COMMAND,
        reason: `${VERIFY_FLOOR_FILE} holds rows no rewrite can keep: ${read.problems.join('; ')}`,
        fix: READ_ROWS,
      });
    }
    const others = read.rows.filter((row) => row.codemod !== id);
    const offers = await offersOf(app, declining(codemods, others), id, to);
    if (offers.length === 0 && round === 0) {
      throw new BadFlagError({
        flag: 'decline',
        command: COMMAND,
        reason: `codemod "${id}" would change nothing in this app, so there is nothing to decline`,
        fix: LISTED,
      });
    }
    const next = offers.map((offer) => ({ codemod: id, ...offer, why }));
    if (dryRun || JSON.stringify(next) === JSON.stringify(rows)) return next;
    rows = next;
    const written = { ...payload, [CODEMODS_DECLINED_FIELD]: [...others, ...rows] };
    await Bun.write(file, `${JSON.stringify(written, null, 2)}\n`);
    // Only a codemod that edits x.verify.json itself can offer differently once the rows land.
    if (!rows.some((row) => row.path === VERIFY_FLOOR_FILE)) return rows;
  }
  return rows;
}
