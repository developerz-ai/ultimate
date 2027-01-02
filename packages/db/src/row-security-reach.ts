// Single responsibility: may one statement sent outside a transaction depend on row security's
// settings. `rowSecureClient` frames a bare statement in a transaction carrying the tenant only when
// this answers yes, and it answers no only when it can prove it: a plain `select` whose every table
// is one the catalog listed as carrying no row security, naming nothing that could reach one.
//
// Fail closed: a shape this cannot read, a table it was not told about, a view, a call off the
// pure list (`row-security-calls.ts`), a function or operator the app defined, a name outside ASCII,
// a write — each is framed, exactly as every bare statement was before.
// Why "no" is safe at all: every policy reads an unset `x.tenant`/`x.cross` as "no row", so a
// missing setting can only hide rows, never show them; the triggers that read `x.actor` fire on
// writes, and a write is always framed.

import { isPlainRead } from './replica-route';
import { callsBeyondPure, oncePerText } from './row-security-calls';
import { stripSqlNoiseKeepingIdentifiers } from './sql-noise';
import { statementTables } from './sql-tables';
import { statementVerb } from './statement-shape';

/** What the catalog said at boot, every name lowercased (`rowSecurityReachOf`). */
export interface RowSecurityReach {
  /** Ordinary and partitioned tables with row security not enabled: a read of one needs no tenant. */
  readonly open: ReadonlySet<string>;
  /**
   * Every other name a statement could reach a guarded row through: tables with row security on,
   * views, materialized views, foreign tables, and the functions the app's schemas define in a
   * language that can run SQL (called as `f(t)` or `t.f`). A word in this set anywhere frames it.
   */
  readonly guarded: ReadonlySet<string>;
  /**
   * The app's schemas hold code a type runs, spelled as the type and never a name: a cast
   * implemented in SQL (`id::app_enum`, `to_json(row)` casting each field), a domain with a
   * CHECK (`org_id::tenant_id`, which may read a setting), or an operator over SQL (`nullif(a, b)`
   * compares through `=` unspelled). No reader of the text can tell which statement runs one:
   * while any exists, every bare statement is framed.
   */
  readonly typesRunCode: boolean;
}

/** A character outside ASCII: an identifier this reader's patterns would cut short (`café`). */
const NOT_ASCII = /[^\t\n\r -~]/;

const WORD = /"((?:[^"]|"")+)"|([A-Za-z_][A-Za-z0-9_$]*)/g;

/** Every identifier the text spells, quoted or bare, lowercased. */
function words(scanned: string): readonly string[] {
  return [...scanned.matchAll(WORD)].map((match) =>
    (match[1] === undefined ? (match[2] ?? '') : match[1].replaceAll('""', '"')).toLowerCase(),
  );
}

/** One per reading of the catalog, and gone with it: a new one judges every text again. */
const judges = new WeakMap<RowSecurityReach, (text: string) => boolean>();

/**
 * `true` when `text` must be sent inside a transaction carrying the tenant; `false` only when it
 * provably reads nothing row security guards. No `reach` — the catalog was never read — is `true`.
 */
export function reachesRowSecurity(text: string, reach: RowSecurityReach | undefined): boolean {
  if (reach === undefined || reach.typesRunCode) return true;
  let judge = judges.get(reach);
  if (judge === undefined) {
    judge = oncePerText((asked) => reaches(asked, reach));
    judges.set(reach, judge);
  }
  return judge(text);
}

function reaches(text: string, reach: RowSecurityReach): boolean {
  // A plain read, opening with `select`: a CTE's names are not tables the catalog listed, and
  // `table`/`values` name no table this reader checks, so both are framed.
  if (statementVerb(text) !== 'select' || !isPlainRead(text)) return true;
  // Comments and literals blanked, so neither a table nor a guarded word hides in one or is
  // invented by one; quoted identifiers kept, since the repository quotes every table it names.
  const scanned = stripSqlNoiseKeepingIdentifiers(text);
  if (NOT_ASCII.test(scanned) || callsBeyondPure(scanned)) return true;
  const tables = statementTables(scanned);
  if (tables.length === 0 || tables.some((table) => !reach.open.has(table))) return true;
  // The table positions are a reader without a parser and can miss one (`from a join b on …, c`),
  // so every word of the statement is checked against the guarded names too.
  return words(scanned).some((word) => reach.guarded.has(word));
}
