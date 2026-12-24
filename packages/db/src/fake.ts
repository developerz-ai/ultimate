// Single responsibility: a `DbClient` that records instead of connecting — a TEST double. It pins
// what was SENT (text, values, order); it executes nothing, so whether Postgres accepts the SQL is
// a question for `pgliteClient()` (issue #1781). Exported from `@ultimat3/db` and kept there.

import type { DbClient } from './client';
import type { SqlFragment } from './sql';

export interface RecordedStatement {
  readonly text: string;
  readonly values: readonly unknown[];
}

export interface StubResponse {
  readonly rows?: readonly unknown[] | undefined;
  readonly affected?: number | undefined;
}

export interface RecordingClient extends DbClient {
  readonly statements: readonly RecordedStatement[];
  /** Statement texts with runs of whitespace collapsed — what assertions actually match on. */
  readonly texts: readonly string[];
  /** Later registrations win, so a test can narrow a general stub. */
  on(match: string | RegExp, response: StubResponse): RecordingClient;
  reset(): void;
}

interface Stub {
  readonly match: string | RegExp;
  readonly response: StubResponse;
}

const squash = (text: string): string => text.replace(/\s+/g, ' ').trim();

function matches(stub: Stub, text: string): boolean {
  return typeof stub.match === 'string' ? text.includes(stub.match) : stub.match.test(text);
}

/**
 * The one statement a recording client cannot answer with silence. `migrate()` polls
 * `pg_try_advisory_lock` until it wins or its deadline passes, so "no rows" reads as "another
 * migrator holds it" — and every migration test in the framework, and in every app, would spend
 * `MIGRATION_LOCK_WAIT_MS` waiting for a lock nobody holds before failing.
 *
 * Registered first, so `on(/pg_try_advisory_lock/, { rows: [{ locked: false }] })` still wins:
 * later registrations override, and a test about contention says so out loud.
 */
const DEFAULT_STUBS: readonly Stub[] = [
  { match: /pg_try_advisory_lock/, response: { rows: [{ locked: true }] } },
];

/**
 * A `DbClient` that records every statement and answers from canned stubs.
 *
 * @remarks **Test-only.** It checks SQL TEXT, not SQL: a statement Postgres would refuse, or would
 * answer differently from the stub, passes. Use it to pin what is sent — the order, the bound
 * values, that nothing was sent — and run any case whose verdict depends on what the database
 * answers on `pgliteClient()` (a real Postgres in-process). Never an app's runtime client: it
 * persists nothing. Exported for app tests; that export is stable, not an invitation.
 */
export function recordingClient(): RecordingClient {
  const statements: RecordedStatement[] = [];
  const stubs: Stub[] = [...DEFAULT_STUBS];

  function respond(fragment: SqlFragment): StubResponse {
    statements.push({ text: fragment.text, values: [...fragment.values] });
    const text = squash(fragment.text);
    for (let index = stubs.length - 1; index >= 0; index -= 1) {
      const stub = stubs[index];
      if (stub !== undefined && matches(stub, text)) return stub.response;
    }
    return {};
  }

  const client: RecordingClient = {
    statements,
    get texts(): readonly string[] {
      return statements.map((statement) => squash(statement.text));
    },
    on(match: string | RegExp, response: StubResponse): RecordingClient {
      stubs.push({ match, response });
      return client;
    },
    reset(): void {
      statements.length = 0;
      // Back to the defaults, never to nothing: `reset()` restores the client a test was handed.
      stubs.splice(0, stubs.length, ...DEFAULT_STUBS);
    },
    async query<T>(fragment: SqlFragment): Promise<readonly T[]> {
      return (respond(fragment).rows ?? []) as readonly T[];
    },
    async one<T>(fragment: SqlFragment): Promise<T | null> {
      const rows = respond(fragment).rows ?? [];
      return (rows[0] as T | undefined) ?? null;
    },
    async execute(fragment: SqlFragment): Promise<number> {
      const response = respond(fragment);
      return response.affected ?? response.rows?.length ?? 0;
    },
  };
  return client;
}
