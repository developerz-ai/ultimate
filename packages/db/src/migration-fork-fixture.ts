// TEST-ONLY. The parts of a migration chain written by hand: a table, what hangs on it, and a step.

import type { IndexDescription, SchemaDescription, TableDescription } from './introspect';
import type { Migration } from './migration-ledger';

export const table = (
  name: string,
  columns: readonly string[] = ['id'],
  extra: Partial<TableDescription> = {},
): TableDescription => ({
  schema: 'public',
  name,
  columns: columns.map((each, at) => ({
    name: each,
    dataType: 'text',
    nullable: true,
    default: null,
    position: at + 1,
  })),
  primaryKey: [],
  indexes: [],
  foreignKeys: [],
  ...extra,
});

export const index = (name: string, more: Partial<IndexDescription> = {}): IndexDescription => ({
  name,
  columns: ['id'],
  unique: false,
  primary: false,
  where: null,
  order: null,
  ...more,
});

export const check = (name: string, expression = 'id is not null') => ({ name, expression });

export const key = (
  referencedTable: string,
  name = 'notes_id_fkey',
  onDelete: string | null = null,
) => ({
  name,
  columns: ['id'],
  referencedTable,
  referencedColumns: ['id'],
  onDelete,
});

export const schema = (...tables: readonly TableDescription[]): SchemaDescription => ({ tables });

export const step = (id: string, up: string, snapshot: SchemaDescription): Migration => ({
  id,
  name: id,
  up,
  down: '',
  snapshot,
});
