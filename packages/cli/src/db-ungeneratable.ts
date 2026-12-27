// The hand-written-SQL rail at the gate: a committed `up` holding statements `x db gen` could
// never have written must say how many, or a squash discards them in silence. Files, not the
// database, so the rail fires in CI. `@ultimat3/db` owns the classifier (`GENERATABLE_FORMS`);
// this file owns the declaration an app makes about its own migration, and the code for it.

// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { UltimateError } from '@ultimat3/core';
import { endOfBlockComment, statementsOf, ungeneratableStatements } from '@ultimat3/db';
import { MIGRATIONS_DIR, readMigrations } from './migrations';
import { type Finding, findingFrom } from './output';

/** The line a migration carries to declare how many hand-written statements its `up` holds. */
export const ungeneratableMarker = (count: number): string => `-- ungeneratable: ${count}`;

/** The whole line, so `-- ungeneratable: 2 was wrong` declares nothing. */
const MARKER_LINE = /^--[ \t]*ungeneratable:[ \t]*(\d+)[ \t]*\r?$/i;

/**
 * The count at the head of one half of a file, or `undefined` where it declares none. The head is
 * whitespace and comments up to the first statement, which is why the marker is a HEADER line: no
 * string and no dollar body has begun there for one to hide in, and one inside a block comment is
 * prose about a marker, up to where Postgres ends that comment.
 */
function declaredIn(half: string): number | undefined {
  let at = 0;
  while (at < half.length) {
    if (half.startsWith('--', at)) {
      const end = half.indexOf('\n', at);
      const line = half.slice(at, end === -1 ? half.length : end);
      const declared = MARKER_LINE.exec(line)?.[1];
      if (declared !== undefined) return Number.parseInt(declared, 10);
      at += line.length;
    } else if (half.startsWith('/*', at)) {
      at = endOfBlockComment(half, at) ?? half.length;
    } else if (/\s/.test(half.charAt(at))) {
      at += 1;
    } else {
      return undefined;
    }
  }
  return undefined;
}

/** Whether `-- down` holds SQL. A marker with none beside it would pass for a reversal, noted or not. */
const reverses = (down: string): boolean => statementsOf(down).length > 0;

/**
 * How many hand-written statements a migration admits to. Absent is `0` — a migration that says
 * nothing has declared nothing, which is what makes the rule apply to every app that never heard
 * of it.
 *
 * Read at the head of either half, the one under `-- down` first: the ledger's checksum covers
 * `up` alone, so that is the only place an APPLIED migration can still take a line. At the top of
 * the file it answered `X_MIGRATION_CONFLICT`, and undoing it brought this finding back.
 *
 * The FIRST marker wins where a file carries two. Taking the largest would let a stale line raise
 * the allowance of the file it sits in, and the direction that fires is `found > declared`.
 */
export function declaredUngeneratable(up: string, down = ''): number {
  return (reverses(down) ? declaredIn(down) : undefined) ?? declaredIn(up) ?? 0;
}

/**
 * A migration holding SQL no declaration carries and no snapshot records.
 *
 * One error per file, never one per statement: the header line declares the whole migration, so a
 * second finding would repeat the instruction the first already gave — `migrationDestructive`'s
 * rule, for the same reason.
 *
 * Two remedies, and the order is deliberate. The marker is always available and always correct:
 * the statement stays, and the next author to squash these migrations is told by the file itself
 * that regenerating it loses something. Re-declaring is available only for the statements an
 * entity can express — an enum is a text column plus a check invariant, which `x db gen` writes —
 * so a `fix:` naming only the second branch would be an instruction some of its readers cannot
 * carry out.
 *
 * `REPLICA IDENTITY FULL` used to be the example of a statement with no second branch at all, and
 * it stopped being one on 2026-08-26 (#357): a live query DECLARES the relations it is patched
 * from (`subscribes:`), `db-subscribes.ts` reads them off the registry the manifest is built from,
 * and `x db gen` emits the ALTER and records it on the snapshot. So the re-declare branch now
 * covers it too: declare `subscribes:` on the live query and regenerate.
 *
 * A committed `replica identity full`/`default` ALTER is NOT counted, `As of 2026-08-26`:
 * `GENERATABLE_FORMS` carries the verb phrase, so a squash no longer loses it and no marker is
 * owed for one. Measured on `examples/dummy/packages/db/migrations/0001_init.sql`: 7 found and 7
 * declared before that entry, 5 and 5 after. `using index` and `nothing` are NOT on the list —
 * the generator emits neither, so those stay hand-written and stay counted.
 */
export class MigrationUngeneratableError extends UltimateError {
  constructor(input: {
    file: string;
    declared: number;
    statements: readonly string[];
    /** The line `-- down` is on, when a reversal follows it: the marker may go there at any time. */
    downLine: number | undefined;
  }) {
    const found = input.statements.length;
    // The count is stated once. `migrationDestructive` says "(and 3 more)" because its subject is
    // one statement plus an unstated remainder; here the number IS the declaration being asked for,
    // so repeating it as a remainder would print the same fact twice in one line.
    const first = `${found === 1 ? '' : `, the first of ${found}`}: ${input.statements[0] ?? ''}`;
    super({
      code: 'X_MIGRATION_UNGENERATABLE',
      cause:
        `${input.file} holds ${found} statement${found === 1 ? '' : 's'} x db gen could not have ` +
        `written and declares ${input.declared}${first}`,
      fix:
        // One literal each: the scan reads each piece of a `+` chain as its own fix line.
        input.downLine !== undefined
          ? `edit ${input.file}:${input.downLine} — add the line "${ungeneratableMarker(found)}" right under "-- down", applied already or not (the checksum covers only what is above it), so a squash carries these statements by hand — or, before it is applied, re-declare what an entity can express (an enum is a text column plus a check invariant) and regenerate: x db gen "<name>"`
          : // Line 1 is real: the header is whatever precedes the first statement.
            `edit ${input.file}:1 — add the header line "${ungeneratableMarker(found)}" before it is applied, so a squash carries these statements by hand; applied already, end the file with "-- down", that same line, and the SQL that reverses it — or, before it is applied, re-declare what an entity can express (an enum is a text column plus a check invariant) and regenerate: x db gen "<name>"`,
    });
  }
}

/** The line of `-- down`: `readMigrations` splits the file there, right after `up` and its blanks. */
function downLineOf(text: string, up: string): number {
  const end = text.indexOf(up) + up.length;
  const blanks = text.slice(end).length - text.slice(end).trimStart().length;
  return text.slice(0, end + blanks).split('\n').length;
}

/**
 * Every committed migration whose `up` holds more hand-written statements than its header admits.
 *
 * `readMigrations` is the reader `x db migrate` applies from, and only its `up` half is judged —
 * a rail checking a list the migrator does not run, or SQL the migrator never sends, enforces
 * nothing. An app with no migrations directory has nothing to declare and reports nothing.
 *
 * A declared count HIGHER than what is there is not a finding: the ratchet only refuses a rise,
 * exactly as `README_FENCE_BACKLOG` and `TEST_TYPECHECK_PINS` do, and a count that fell is a pin
 * nobody lowered rather than SQL nobody can see.
 */
export async function checkUngeneratableMigrations(root: string): Promise<readonly Finding[]> {
  const findings: Finding[] = [];
  for (const migration of await readMigrations(root)) {
    const statements = ungeneratableStatements(migration.up);
    const declared = declaredUngeneratable(migration.up, migration.down);
    if (statements.length <= declared) continue;
    const file = `${MIGRATIONS_DIR}/${migration.id}.sql`;
    const downLine = reverses(migration.down)
      ? downLineOf(await Bun.file(join(root, file)).text(), migration.up)
      : undefined;
    findings.push({
      ...findingFrom(new MigrationUngeneratableError({ file, declared, statements, downLine })),
      at: file,
    });
  }
  return findings;
}
