// What row security costs a statement before it is sent: its text is read for anything that could
// change the session, and for the tables it names. `first` sends a text nobody has sent before, which
// is what every send cost until the answer was kept; `again` sends one text over and over, as an app's
// repository does. No database: the client under it answers at once, so the difference is the reading.
//
//   bun run scripts/bench/statement-text.bench.ts [--json] [--out=<file.json>]

import {
  type DbClient,
  raw,
  rowSecureClientWithReach,
  setTransactionSettings,
  withStatementAttribution,
  withTransaction,
} from '../../packages/db/src/index';
import { flagString, parseScriptArgs } from '../lib/args';
import { boxFacts } from './http-hello';

export interface TextTiming {
  readonly case: 'a repository read' | 'raw sql' | 'a repository read in a transaction';
  /** Of one send, in microseconds. */
  readonly firstUs: number;
  readonly againUs: number;
}

const inert: DbClient = {
  query: async () => [],
  one: async () => null,
  execute: async () => 0,
};

const COLUMNS = Array.from({ length: 18 }, (_, n) => `"column_name_${n}"`).join(', ');
/** A list page's read as the repository compiles one, 18 columns wide; `n` makes it another text. */
const textOf = (n: number): string =>
  `select ${COLUMNS} from "plans" where "org_id" = $1 and "deleted_at" is null and lower("name") = $2 order by "created_at" desc, "id" desc limit ${n}`;

/** Microseconds a send in the best of `rounds` loops: on a shared box, the one least disturbed. */
async function usPer(
  sends: number,
  rounds: number,
  send: (text: string) => Promise<unknown>,
  text: () => string,
): Promise<number> {
  let best = Number.POSITIVE_INFINITY;
  for (let round = 0; round < rounds; round += 1) {
    const texts = Array.from({ length: sends }, text);
    const started = Bun.nanoseconds();
    for (const one of texts) await send(one);
    best = Math.min(best, (Bun.nanoseconds() - started) / sends / 1_000);
  }
  return Math.round(best * 10) / 10;
}

export async function benchStatementText(
  sends = 5_000,
  rounds = 9,
): Promise<readonly TextTiming[]> {
  const client = rowSecureClientWithReach(inert, () => reading);
  const reading = { open: new Set(['plans']), guarded: new Set(['members']), typesRunCode: false };
  const generated = (text: string, to: DbClient = client): Promise<unknown> =>
    withStatementAttribution('plans', 'findMany', () => to.query(raw(text)));
  const cases: readonly (readonly [TextTiming['case'], (text: string) => Promise<unknown>])[] = [
    ['a repository read', (text) => generated(text)],
    [
      'a repository read in a transaction',
      (text) => withTransaction((tx) => generated(text, tx), { client, readOnly: true }),
    ],
    ['raw sql', (text) => client.query(raw(text))],
  ];
  let other = 1_000_000;
  const another = (): string => {
    other += 1;
    return textOf(other);
  };
  const same = textOf(20);
  setTransactionSettings(() => ({ 'x.tenant': 'a' }));
  try {
    const timings: TextTiming[] = [];
    for (const [name, send] of cases) {
      timings.push({
        case: name,
        firstUs: await usPer(sends, rounds, send, another),
        againUs: await usPer(sends, rounds, send, () => same),
      });
    }
    return timings;
  } finally {
    setTransactionSettings(undefined);
  }
}

if (import.meta.main) {
  const args = parseScriptArgs(Bun.argv.slice(2));
  const results = await benchStatementText();
  const data = { box: boxFacts(Bun.env), characters: textOf(20).length, results };
  const out = flagString(args, 'out');
  if (typeof out === 'string') await Bun.write(out, `${JSON.stringify(data, null, 2)}\n`);
  if (args.json) console.log(JSON.stringify(data, null, 2));
  else
    for (const r of results) console.log(`${r.case}: ${r.firstUs} µs first, ${r.againUs} µs again`);
}
