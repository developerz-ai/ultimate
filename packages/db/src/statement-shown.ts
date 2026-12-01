// Single responsibility: a statement whose wire text the framework's telemetry must not show. The
// BEGIN batch splices its values; spans, `db.statement` text, error excerpts and the sweep read its
// bound twin, the values in `db.statement.values` as a bound statement's always were. Postgres's
// own `log_statement` still logs the wire text: the value is in the server's log.

import type { SqlFragment } from './sql';

const twins = new WeakMap<SqlFragment, SqlFragment>();

/** `wire`, sent as it is, shown everywhere else as `shown`. */
export function sentAs(wire: SqlFragment, shown: SqlFragment): SqlFragment {
  twins.set(wire, shown);
  return wire;
}

/** What telemetry reads for `fragment`: its bound twin, or itself. */
export function shownOf(fragment: SqlFragment): SqlFragment {
  return twins.get(fragment) ?? fragment;
}
