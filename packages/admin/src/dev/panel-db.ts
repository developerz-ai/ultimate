// Panel: DB.
// Kills: "what is actually in the table, and does it match the migrations?" — psql in a tab,
// read-only by default, plus the schema diff against the migration history.

import { isUltimateError } from '@ultimat3/core';
import { assertReadOnlyQuery } from '@ultimat3/mcp';
import { DevSourceUnavailableError } from '../errors';
import type { DriftFact, SqlResult, TableFact } from './facts';
import type { DevPanel } from './panel';

/**
 * Where the whole schema can be READ, as SQL: the dump `x db gen` writes from the migrations, one
 * file per table, with the framework's own tables under `framework/`. The table list above it is
 * what THIS database holds; the dump is what the migrations say every database holds, and the
 * gate keeps it true (`X_SCHEMA_DUMP_DRIFT`).
 *
 * A path and a command, not a URL: `/_x` serves no files, and the panel's job is to say where to
 * look. The directory is `@ultimat3/cli`'s `SCHEMA_DUMP_DIR` repeated — this package sits below
 * the CLI and cannot import it — and `packages/cli/src/db-schema-dump.test.ts` holds the two equal.
 */
export interface SchemaDumpLink {
  /** App-root-relative, POSIX. */
  readonly directory: string;
  /** The one command that rewrites it. */
  readonly regenerate: string;
}

const SCHEMA_DUMP: SchemaDumpLink = Object.freeze({
  directory: 'packages/db/schema',
  regenerate: 'x db gen',
});

export interface DbPanelData {
  readonly tables: readonly TableFact[];
  readonly schemaDump: SchemaDumpLink;
  /**
   * `null` when no host wired the check — NOT `[]`. Drift is the entities against the database,
   * so it needs the connection this process may not have, and an empty list reads as "the schema
   * matches", which is the one answer a panel that never looked has not earned. The same
   * distinction `panel-timeline.ts` draws for `nPlusOne` and `panel-live.ts` for its subscribers.
   */
  readonly drift: readonly DriftFact[] | null;
  readonly sql: string | null;
  readonly result: SqlResult | null;
  /** Set when a statement was refused; the panel shows it instead of a result grid. */
  readonly refused: string | null;
  readonly readOnly: boolean;
}

/**
 * Every span Postgres reads as opaque text rather than as SQL, in one left-to-right scan: a
 * `'…'` string (`''` escapes included), a `"…"` quoted identifier (`""` included), a
 * `$tag$…$tag$` dollar-quoted body, a `--` line comment and a slash-star block comment.
 *
 * One lexical pass, not five. Sequential passes cannot be ordered correctly, because each form can
 * contain the opener of any other: blanking comments first eats the `--` inside `'…'`, and
 * blanking strings first eats the `'` inside a comment. A single left-to-right scan resolves
 * that the way a lexer does: whichever token *starts* first consumes the rest.
 *
 * A scan, not the old `(?:[^']|'')*` / `[\s\S]*?` regex: those nested quantifiers over
 * developer-controlled SQL are the js/polynomial-redos finding. Closing delimiters are indexed
 * first, so even unsuccessful lookups do not repeatedly scan the remaining input.
 *
 * This is NO LONGER a security scan and must not be read as one. It once fed a write-keyword
 * check in this file; that check is gone and `assertReadOnlyQuery` owns the question. All this
 * decides now is "did the developer type a statement, or only a comment".
 */
export const blankOpaqueSpans = (sql: string): string => {
  const out = sql.split('');
  const blank = (from: number, to: number): void => {
    for (let at = from; at < to; at += 1) out[at] = ' ';
  };
  const charAt = (at: number): string => sql.charAt(at);

  // A dollar can end one candidate and start another, so retain overlapping candidates too.
  const nextDollar = new Map<number, number>();
  const lastDollar = new Map<string, number>();
  let nextBlock = -1;
  const blockClosers: number[] = [];
  for (let i = 0; i < sql.length; i += 1) {
    if (charAt(i) === '*' && charAt(i + 1) === '/') blockClosers.push(i);
    if (charAt(i) !== '$') continue;
    let end = i + 1;
    if (/[A-Za-z_]/.test(charAt(end))) {
      end += 1;
      while (/\w/.test(charAt(end))) end += 1;
    }
    if (charAt(end) !== '$') continue;
    const tag = sql.slice(i, end + 1);
    const previous = lastDollar.get(tag);
    if (previous !== undefined) nextDollar.set(previous, i);
    lastDollar.set(tag, i);
    i = end - 1;
  }

  let at = 0;
  while (at < sql.length) {
    const char = charAt(at);

    // Quoted literal. The old regex took the last doubled-quote escape that still left a closer,
    // but a later lone quote closed first. Replay that choice without ever stepping backwards.
    if (char === "'" || char === '"') {
      let next = at + 1;
      let lastEscape = -1;
      while (next < sql.length) {
        const current = charAt(next);
        if (current !== char) {
          next += 1;
          continue;
        }
        if (charAt(next + 1) === char && charAt(next + 2) === char) {
          lastEscape = next + 2;
          next += 2;
          continue;
        }
        blank(at, next + 1);
        at = next + 1;
        break;
      }
      if (next >= sql.length) {
        if (lastEscape === -1) at += 1;
        else {
          blank(at, lastEscape);
          at = lastEscape;
        }
      }
      continue;
    }

    // Dollar-quoted body. The opener's tag is the closer, including the bare `$$` tag.
    if (char === '$') {
      let tagEnd = at + 1;
      if (/[A-Za-z_]/.test(charAt(tagEnd))) {
        tagEnd += 1;
        while (/\w/.test(charAt(tagEnd))) tagEnd += 1;
      }
      if (charAt(tagEnd) !== '$') {
        at += 1;
        continue;
      }
      const tag = sql.slice(at, tagEnd + 1);
      let close = nextDollar.get(at);
      if (close !== undefined && close <= tagEnd) close = nextDollar.get(close);
      if (close === undefined) {
        at += 1;
        continue;
      }
      blank(at, close + tag.length);
      at = close + tag.length;
      continue;
    }

    if (char === '-' && charAt(at + 1) === '-') {
      let end = sql.indexOf('\n', at);
      if (end === -1) end = sql.length;
      blank(at, end);
      at = end;
      continue;
    }

    if (char === '/' && charAt(at + 1) === '*') {
      while (nextBlock + 1 < blockClosers.length && (blockClosers[nextBlock + 1] ?? -1) < at + 2) {
        nextBlock += 1;
      }
      const end = blockClosers[nextBlock + 1];
      if (end === undefined) {
        at += 1;
        continue;
      }
      blank(at, end + 2);
      at = end + 2;
      continue;
    }

    at += 1;
  }
  return out.join('');
};

/**
 * Blanks every comment and literal so `-- still typing` and `/* … *​/` read as an empty box
 * rather than as a refusal. Blanked to spaces, never deleted, so `whe`+`re` never fuses into a
 * new word.
 *
 * Says NOTHING about whether the statement is safe, and in particular nothing about an
 * unterminated delimiter: the scanner leaves one verbatim, which used to be described here as
 * failing closed. It was — for a keyword scan that no longer exists. `assertReadOnlyQuery` is
 * what refuses an unterminated delimiter now, in all five forms.
 */
function sanitize(sql: string): string {
  return blankOpaqueSpans(sql);
}

/**
 * Read-only is enforced here, not just in the UI: /_x runs with the developer's own DB
 * credentials, so "the textarea only sends SELECTs" would be the whole safety story.
 * The developer's own client (`psql "$DATABASE_URL"`) is the deliberate way out.
 *
 * ONE implementation of "is this a read", and it is `@ultimat3/mcp`'s. That guard refuses four
 * things this file's own keyword scan never did — a batch of statements, a call into the
 * `pg_read_*`/`pg_advisory_*`/`pg_sleep`/`set_config` families (a prefix, so a member Postgres adds
 * next release is refused on the day it ships), `FOR UPDATE`, and a delimiter that never closes in
 * any of its five forms (`'`, `E'`, `"`, `$tag$`, slash-star) — and a second, weaker copy of a
 * security rule is how the two drift apart. Downward, not sideways: `admin` is tier 5, `mcp` is
 * tier 4, and `@ultimat3/mcp` is already a dependency of this package (`src/mcp.ts`).
 *
 * NOTHING about the verdict stays local, deliberately. A local unterminated-delimiter refusal
 * lived here for one revision and was deleted: it tested for a surviving `'` or `"`, so it caught
 * three of the five forms and let `select $tag$ ; delete from members` fall through to the shared
 * guard — one failure mode with two different explanations, the local one calling a dollar-quoted
 * body "a quote". A second detector for a property the guard below already owns and tests is the
 * drift this delegation exists to remove.
 *
 * What stays local is the emptiness test and the WAY OUT: `@ultimat3/mcp` tells its caller to
 * expose an action, which is not advice a developer standing at `/_x` can act on. Only this file
 * knows which reader it is talking to.
 *
 * The verdict carries the RUNNABLE STRING, never just a yes. `assertReadOnlyQuery` documents that
 * what it returns is what the caller must execute — every check it made ran on a stripped form,
 * and the return is the reconciled one. This panel threw that value away and executed the
 * textarea's own bytes, so the two callers of one guard disagreed about which string runs.
 * `@ultimat3/mcp`'s own `dev-server.ts` honours the contract; a `string | null` return here made
 * it impossible to.
 */
export type ReadOnlyVerdict =
  /** Safe to execute — and `sql` is the string to execute, not the one that was typed. */
  | { readonly kind: 'runnable'; readonly sql: string }
  /** The sentence to show instead of a result grid. */
  | { readonly kind: 'refused'; readonly refused: string };

export function assertReadOnly(sql: string): ReadOnlyVerdict {
  // Nothing to run — a blank box or a comment the developer is still writing, not a refusal, and
  // not something the guard can hand a statement back for either (it refuses an empty one). The
  // caller's own text goes through: a comment against a database is a no-op, and flashing a
  // refusal mid-keystroke is the failure this branch exists to avoid.
  if (sanitize(sql).trim() === '') return { kind: 'runnable', sql };
  try {
    return { kind: 'runnable', sql: assertReadOnlyQuery(sql) };
  } catch (error) {
    // Structurally, never `String(error)`: the guard throws an `UltimateError` whose `cause` is
    // the sentence a developer needs, and anything else here is a bug in the guard, not a verdict.
    if (!isUltimateError(error)) throw error;
    // Two classes arrive through one code, and the panel cannot tell them apart without reading
    // another package's prose — so the way out is phrased to be true for both. It used to assert
    // `Run it with: x db psql --write`, which is the wrong instruction for a missing quote — and
    // named a command `x db` never had. The way out for a write is the developer's own client.
    return {
      kind: 'refused',
      refused: `refused: ${error.cause}. Fix the statement, or — if it is meant to write — run it in your own client: psql "$DATABASE_URL"`,
    };
  }
}

export const dbPanel: DevPanel<DbPanelData> = {
  key: 'db',
  titleKey: 'dev.panel.db.title',
  questionKey: 'dev.panel.db.question',
  async data(sources, params): Promise<DbPanelData> {
    // The drift half degrades on its own: a host with no drift check must still get the table
    // list and the SQL box. Only `DevSourceUnavailableError` is caught — a checker that ran and
    // FAILED is a diagnostic, and reaches `panelPayload` with its code and its fix.
    const [tables, drift] = await Promise.all([
      sources.tables(),
      sources.drift().catch((error: unknown) => {
        if (!(error instanceof DevSourceUnavailableError)) throw error;
        return null;
      }),
    ]);
    const sql = params.get('sql');
    if (sql === null || sql.trim() === '') {
      return {
        tables,
        schemaDump: SCHEMA_DUMP,
        drift,
        sql: null,
        result: null,
        refused: null,
        readOnly: true,
      };
    }

    // `verdict.sql`, never `sql`: what the guard proved read-only is what runs. `sql` below is
    // what stays in the textarea for the operator to edit, which is a different question.
    const verdict = assertReadOnly(sql);
    return {
      tables,
      schemaDump: SCHEMA_DUMP,
      drift,
      sql,
      result: verdict.kind === 'runnable' ? await sources.runSql(verdict.sql) : null,
      refused: verdict.kind === 'refused' ? verdict.refused : null,
      readOnly: true,
    };
  },
};
