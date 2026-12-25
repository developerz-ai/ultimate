// Single responsibility: a schema written as what one migration changed of the state it was generated
// after, and every state of a chain read back whole. A sidecar holds the change; no reader sees one.

import { isJsonObject } from '@ultimat3/core';
import type { DbError } from './errors';
import type { SchemaDescription, TableDescription, ViewDescription } from './introspect';
import { migrationSnapshotEdited, migrationSnapshotParentMissing } from './migration-errors';
import type { Migration } from './migration-ledger';
import { parseSnapshot } from './snapshot-parse';

export interface TableName {
  readonly schema: string;
  readonly name: string;
}

/** What `<id>.snapshot.json` holds, unless there was no state to change: then the whole schema. */
export interface SnapshotChange {
  /** The migration this one was generated after. For a reader: `base` is what decides. */
  readonly after: string;
  /** `sidecarHash` of that migration's sidecar, so it is found under any name, and an edit is seen. */
  readonly base: string;
  /** Each new or changed table, whole. */
  readonly changed: readonly TableDescription[];
  readonly dropped?: readonly TableName[] | undefined;
  /** Every view, when one of them changed: they are few, and their order is the one they build in. */
  readonly views?: readonly ViewDescription[] | undefined;
}

/** Why a state cannot be trusted: the one it was generated after is not here, or was edited since. */
export interface SnapshotParentTrouble {
  readonly after: string;
  readonly why: 'gone' | 'changed';
}

export interface SnapshotState {
  /** Absent for a sidecar that does not parse, or one whose parent has no state. */
  readonly snapshot?: SchemaDescription | undefined;
  readonly parent?: SnapshotParentTrouble | undefined;
}

/** A sidecar as it lies on disk: its migration, and its JSON. */
export interface SidecarJson {
  readonly id: string;
  readonly json: unknown;
}

const byName = (a: TableName, b: TableName): number =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : a.schema < b.schema ? -1 : 1;

const keyOf = ({ schema, name }: TableName): string => JSON.stringify([schema, name]);

/** Of the JSON, not the bytes or the parsed schema: no formatter and no newer parser moves it. */
export const sidecarHash = (json: unknown): string =>
  new Bun.CryptoHasher('sha256').update(JSON.stringify(json)).digest('hex').slice(0, 16);

/** As the reader hands it back: a state just generated and one read from disk compare equal. */
function readBack(schema: SchemaDescription): SchemaDescription {
  const { tables, views } = schema;
  return parseSnapshot(JSON.parse(JSON.stringify({ tables, views }))) ?? schema;
}

/** What `now` changed of `before`: `withChange` of the two is `now` again. */
export function snapshotChange(
  before: SchemaDescription,
  now: SchemaDescription,
  parent: { readonly after: string; readonly base: string },
): SnapshotChange {
  const [was, is] = [readBack(before), readBack(now)];
  const old = new Map(was.tables.map((table) => [keyOf(table), JSON.stringify(table)]));
  const kept = new Set(is.tables.map(keyOf));
  const dropped = was.tables.filter((table) => !kept.has(keyOf(table)));
  const views = is.views ?? [];
  return {
    after: parent.after,
    base: parent.base,
    changed: is.tables.filter((table) => old.get(keyOf(table)) !== JSON.stringify(table)),
    ...(dropped.length === 0
      ? {}
      : { dropped: dropped.map(({ schema, name }) => ({ schema, name })) }),
    ...(JSON.stringify(views) === JSON.stringify(was.views ?? []) ? {} : { views }),
  };
}

export function withChange(before: SchemaDescription, change: SnapshotChange): SchemaDescription {
  const tables = new Map(before.tables.map((table) => [keyOf(table), table]));
  for (const table of change.dropped ?? []) tables.delete(keyOf(table));
  for (const table of change.changed) tables.set(keyOf(table), table);
  const views = change.views ?? before.views ?? [];
  return {
    tables: [...tables.values()].sort(byName),
    ...(views.length === 0 ? {} : { views }),
  };
}

const isTableName = (value: unknown): value is TableName =>
  isJsonObject(value) && typeof value['schema'] === 'string' && typeof value['name'] === 'string';

/** Parsed to the last field, as `parseSnapshot` is: anything else is no change, never half of one. */
function parseChange(value: unknown): SnapshotChange | undefined {
  if (!isJsonObject(value)) return undefined;
  const { after, base, changed, dropped, views } = value;
  if (typeof after !== 'string' || typeof base !== 'string') return undefined;
  if (!(dropped === undefined || (Array.isArray(dropped) && dropped.every(isTableName)))) {
    return undefined;
  }
  const stated = parseSnapshot({ tables: changed, ...(views === undefined ? {} : { views }) });
  if (stated === undefined) return undefined;
  return {
    after,
    base,
    changed: stated.tables,
    ...(dropped === undefined ? {} : { dropped }),
    ...(stated.views === undefined ? {} : { views: stated.views }),
  };
}

interface HeldState extends SnapshotState {
  readonly id: string;
  /** Asked only of a sidecar another one may stand on: a whole one is long. */
  readonly hash: () => string;
}

/** The state `change` was generated after, among the `earlier` ones: by what it was, then by name. */
function parentOf(
  change: SnapshotChange,
  earlier: readonly HeldState[],
): { readonly held?: HeldState | undefined; readonly trouble?: SnapshotParentTrouble | undefined } {
  const named = earlier.find((state) => state.id === change.after);
  const isBase = (state: HeldState): boolean => state.hash() === change.base;
  const same = named !== undefined && isBase(named) ? named : earlier.find(isBase);
  if (same?.snapshot !== undefined) return { held: same };
  const { after } = change;
  return named?.snapshot === undefined
    ? { trouble: { after, why: 'gone' } }
    : { held: named, trouble: { after, why: 'changed' } };
}

/**
 * Every state of a chain, by migration. A sidecar with `tables` is a whole schema, as each was until
 * 33.3; one with `after` is a change of an EARLIER state, never of the one before it in the list. So
 * the state of a migration another branch generated knows nothing of the branch it was merged beside,
 * and `migrationFork` finds the two as it always did.
 */
export function snapshotStates(
  sidecars: readonly SidecarJson[],
): ReadonlyMap<string, SnapshotState> {
  const states: HeldState[] = [];
  for (const { id, json } of [...sidecars].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    let known: string | undefined;
    const hash = (): string => {
      known ??= sidecarHash(json);
      return known;
    };
    const whole = parseSnapshot(json);
    const change = whole === undefined ? parseChange(json) : undefined;
    if (change === undefined) {
      states.push({ id, hash, snapshot: whole });
      continue;
    }
    const { held, trouble } = parentOf(change, states);
    states.push({
      id,
      hash,
      snapshot: held?.snapshot === undefined ? undefined : withChange(held.snapshot, change),
      ...(trouble === undefined ? {} : { parent: trouble }),
    });
  }
  return new Map(
    states.map(({ id, snapshot, parent }) => [
      id,
      {
        ...(snapshot === undefined ? {} : { snapshot }),
        ...(parent === undefined ? {} : { parent }),
      },
    ]),
  );
}

/** The first sidecar whose parent is gone or edited: every later state is made of it. */
export function brokenSnapshot(migrations: readonly Migration[]): DbError | undefined {
  const first = [...migrations]
    .sort((a, b) => (a.id < b.id ? -1 : 1))
    .find((migration) => migration.snapshotParent !== undefined);
  if (first?.snapshotParent === undefined) return undefined;
  const { after, why } = first.snapshotParent;
  return why === 'gone'
    ? migrationSnapshotParentMissing(first.id, after)
    : migrationSnapshotEdited(first.id, after);
}
