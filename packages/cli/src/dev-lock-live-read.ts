// Reads of an embedded database a live `x dev` holds, answered BY that process: a `DbClient` whose
// every statement is a POST to its read-only `/_x/db`. PGlite takes one opener, so a command beside
// `x dev` asks the holder, as `x db migrate` does, and never opens `.x/pgdata` a second time.

import type { DbClient, SqlFragment } from '@ultimat3/db';
import { literal } from '@ultimat3/db';
import { t } from '@ultimat3/schema';
import { askDev, unreadable } from './db-migrate-through-dev';
import { DevAlreadyRunningError, type DevLock } from './dev-lock';

/** The holder's SQL panel (`dev-dashboard.ts`): parsed, READ ONLY, rolled back, SELECT-only role. */
const DOOR = '/_x/db';

/** `DEV_SQL_MAX_ROWS`, the most rows the door answers. Pinned equal by `dev-lock-live.test.ts`. */
export const DOOR_MAX_ROWS = 500;

/** The door's own statement timeout is 5 s; the rest is a dev server busy with a rebuild. */
const DOOR_WAIT_MS = 30_000;

/** Who holds the database, and the refused command's own words for a read the door cannot answer. */
export interface Held {
  readonly lock: DevLock;
  readonly stateDir: string;
  readonly resume?: readonly string[] | undefined;
}

const refuse = (held: Held, unanswered: string): DevAlreadyRunningError =>
  new DevAlreadyRunningError({
    lock: held.lock,
    stateDir: held.stateDir,
    embeddedDb: true,
    unanswered,
    ...(held.resume === undefined ? {} : { resume: held.resume }),
  });

const ANSWER = t.object({
  refused: t.nullable(t.string),
  result: t.nullable(
    t.object({ columns: t.array(t.string), rows: t.array(t.array(t.nullable(t.json()))) }),
  ),
});

export interface DoorRows {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly unknown[])[];
}

/** `sec-fetch-site` as `postJson` sends it, for its reason: the app's CSRF check runs first. */
const post =
  (statement: string) =>
  async (url: string): Promise<unknown> =>
    (await (
      await fetch(url, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'sec-fetch-site': 'same-origin',
        },
        body: JSON.stringify({ sql: statement }),
        signal: AbortSignal.timeout(DOOR_WAIT_MS),
        // `x dev --tls` serves its own development certificate, and this dials loopback only.
        tls: { rejectUnauthorized: false },
      })
    ).json()) as unknown;

/** One statement, run by the holder. A statement its database refuses throws under its own code. */
export async function askDoor(held: Held, statement: string): Promise<DoorRows> {
  const answer = await askDev(
    held.lock,
    held.stateDir,
    {
      path: DOOR,
      resume: held.resume ?? [],
      read: (data) => {
        const parsed = ANSWER.safeParse(data);
        return parsed.issues === undefined ? { value: parsed.value } : unreadable(parsed.issues);
      },
    },
    post(statement),
  ).catch((error: unknown) => {
    // `askDev` closes with `resume`'s fix; a caller with no command of its own has none to run.
    if (held.resume !== undefined || !(error instanceof DevAlreadyRunningError)) throw error;
    throw refuse(held, `its ${DOOR} did not answer`);
  });
  if (answer.result === null) throw refuse(held, answer.refused ?? `its ${DOOR} ran nothing`);
  return answer.result;
}

/** A quoted span or a comment, kept as written, or a `$n` outside every one of them. */
const SPAN = /'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\/|\$(\d+)/g;

/** A bound value as SQL text: the door takes a statement and no values. */
function rendered(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return String(value);
  // Bracketed: `::int` binds tighter than a minus sign.
  if (typeof value === 'number' || typeof value === 'bigint') return `(${String(value)})`;
  if (Array.isArray(value)) return `array[${value.map(rendered).join(', ')}]`;
  if (value instanceof Uint8Array) return literal(`\\x${Buffer.from(value).toString('hex')}`).text;
  return literal(value instanceof Date ? value.toISOString() : String(value)).text;
}

const inlined = ({ text, values }: SqlFragment): string =>
  text.replace(SPAN, (span, index?: string) =>
    index === undefined ? span : rendered(values[Number(index) - 1]),
  );

/** `JSON.stringify` of the `Date` a driver answers for a timestamp, and of nothing shorter. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const revived = (cell: unknown): unknown =>
  typeof cell === 'string' && ISO_INSTANT.test(cell) ? new Date(cell) : cell;

/**
 * The holder's database as a client that reads. A write is refused before it is sent; one the
 * statement hides (`delete … returning`) is refused by the door, which runs it READ ONLY.
 */
export function heldClient(held: Held): DbClient {
  const query = async <T>(fragment: SqlFragment): Promise<readonly T[]> => {
    const { columns, rows } = await askDoor(held, inlined(fragment));
    if (rows.length >= DOOR_MAX_ROWS) {
      throw refuse(
        held,
        `its ${DOOR} answers at most ${DOOR_MAX_ROWS} rows and this read has more`,
      );
    }
    return rows.map(
      (row) => Object.fromEntries(columns.map((name, at) => [name, revived(row[at])])) as T,
    );
  };
  return {
    query,
    one: async <T>(fragment: SqlFragment) => (await query<T>(fragment))[0] ?? null,
    execute: () => Promise.reject(refuse(held, `its ${DOOR} only reads`)),
  };
}
