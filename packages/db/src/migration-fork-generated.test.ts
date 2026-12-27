// The detector against the generator itself: a refusal on `x db migrate` is only safe if nothing
// the generator writes in a straight line can look like a fork. Each step below is one real diff,
// including those whose work lands in a `-- transaction: false` follow-up.

import { expect, test } from 'bun:test';
import type {
  ColumnDescriptionLike,
  EntityDescriptionLike,
  IndexDescriptionLike,
} from './entity-shape';
import type { GeneratedMigration } from './generate';
import { generateMigration } from './generate';
import type { SchemaDescription } from './introspect';
import { migrationFork } from './migration-fork';
import type { Migration } from './migration-ledger';

const column = (
  name: string,
  overrides: Partial<ColumnDescriptionLike> = {},
): ColumnDescriptionLike => ({
  property: name,
  column: name,
  kind: 'text',
  notNull: false,
  primaryKey: false,
  unique: false,
  hasDefault: false,
  check: null,
  references: null,
  ...overrides,
});

const ID = column('id', { kind: 'uuid', primaryKey: true, notNull: true, hasDefault: true });

const index = (name: string, columns: readonly string[]): IndexDescriptionLike => ({
  name,
  columns,
  unique: false,
  where: null,
  order: null,
});

const entity = (
  table: string,
  overrides: Partial<EntityDescriptionLike> = {},
): EntityDescriptionLike => ({
  name: table,
  table,
  primaryKey: ['id'],
  columns: [ID],
  indexes: [],
  ...overrides,
});

const NOTE = column('note');
const OWNER = column('owner_id', { kind: 'uuid', references: 'owners.id' });
const NOTE_CHECK = {
  name: 'note_short',
  kind: 'check',
  message: 'm',
  sql: 'length(note) < 9',
  where: null,
} as const;

/** Each entry is the whole declared schema at one point in an app's life. */
const LIFE: readonly (readonly EntityDescriptionLike[])[] = [
  [entity('posts')],
  [entity('posts', { columns: [ID, NOTE] })],
  [
    entity('posts', {
      columns: [ID, NOTE],
      indexes: [{ ...index('posts_note_key', ['note']), unique: true }],
    }),
  ],
  [entity('posts', { columns: [ID, NOTE] })],
  [entity('posts', { columns: [ID, NOTE], indexes: [index('posts_note_idx', ['note'])] })],
  // Widened: the old index dropped and a new one built, both in the concurrent follow-up.
  [entity('posts', { columns: [ID, NOTE], indexes: [index('posts_note_id_idx', ['note', 'id'])] })],
  [entity('posts', { columns: [ID, NOTE], invariants: [NOTE_CHECK] })],
  [entity('posts', { columns: [ID, NOTE] }), entity('owners')],
  [entity('posts', { columns: [ID, NOTE, OWNER] }), entity('owners')],
  [entity('posts', { columns: [ID, NOTE] }), entity('owners')],
  [entity('posts'), entity('owners')],
  [entity('owners')],
  [entity('owners'), entity('posts')],
];

/** What a rename says of itself: the column, with all that is named after it, then an index's name. */
const slugged = (name: string, taken: boolean): readonly EntityDescriptionLike[] => [
  entity('owners', taken ? { columns: [ID, NOTE], indexes: [index('shared_idx', ['note'])] } : {}),
  entity('posts', {
    columns: [
      ID,
      column(name, { unique: true, check: `${name} <> ''` }),
      column('owner_id', { kind: 'uuid', references: 'owners.id' }),
    ],
    indexes: taken ? [index('posts_owner_idx', ['owner_id'])] : [index('shared_idx', ['owner_id'])],
  }),
];
const RENAMED: readonly (readonly [string, readonly EntityDescriptionLike[]])[] = [
  ['add slug', slugged('slug', false)],
  ['rename slug to handle', slugged('handle', false)],
  ['take the name', slugged('handle', true)],
  ['rename handle to slug', slugged('slug', false)],
  ['drop slug', [entity('owners'), entity('posts')]],
  ['add slug again', slugged('slug', false)],
];

const asStep = (generated: GeneratedMigration, order: number): Migration => ({
  id: `${String(order).padStart(4, '0')}_${generated.name}`,
  name: generated.name,
  up: generated.up,
  down: generated.down,
  snapshot: generated.snapshot,
});

test('a chain the generator wrote in a straight line is never a fork, at any point', () => {
  const chain: Migration[] = [];
  let current: SchemaDescription = { tables: [] };
  const life = LIFE.map((entities, at) => [`step ${String(at)}`, entities] as const);
  [...life, ...RENAMED].forEach(([name, entities], at) => {
    const generated = generateMigration({
      entities,
      current,
      name,
      allowDestructive: true,
      rollingUnsafe: true,
    });
    expect(generated.up.trim()).not.toBe('');
    chain.push(asStep(generated, chain.length));
    const followUp = generated.followUp;
    if (followUp !== undefined) chain.push(asStep(followUp, chain.length));
    current = (followUp ?? generated).snapshot;
    expect({ at, fork: migrationFork(chain) }).toEqual({ at, fork: undefined });
  });
});

/** One `generateMigration` from `current`, and its follow-up when it has one, as chain steps. */
const generatedSteps = (
  entities: readonly EntityDescriptionLike[],
  current: SchemaDescription,
  name: string,
  first: number,
): readonly Migration[] => {
  const generated = generateMigration({
    entities,
    current,
    name,
    allowDestructive: true,
    rollingUnsafe: true,
  });
  const steps = [asStep(generated, first)];
  if (generated.followUp !== undefined) steps.push(asStep(generated.followUp, first + 1));
  return steps;
};

// #1478: one branch widens an index (drops `t_a_idx`, builds `t_a_b_idx`), another adds a table
// from the same parent. The merge must replay the drop as well as the build, or the next `x db gen`
// drops `t_a_idx` again in a migration of its own.
test('a fork where one branch dropped an index merges to what the chain builds, owing no migration', () => {
  const a = column('a');
  const b = column('b');
  const parent = [entity('t', { columns: [ID, a, b], indexes: [index('t_a_idx', ['a'])] })];
  const widened = [entity('t', { columns: [ID, a, b], indexes: [index('t_a_b_idx', ['a', 'b'])] })];
  const base = generatedSteps(parent, { tables: [] }, 'parent', 0);
  const from = base.at(-1)?.snapshot ?? expect.unreachable('the parent records a snapshot');
  const left = generatedSteps(widened, from, 'widen index', base.length);
  const right = generatedSteps([...parent, entity('u')], from, 'add u', base.length + left.length);
  const fork = migrationFork([...base, ...left, ...right]);
  if (fork === undefined) return expect.unreachable('the right branch never heard of t_a_b_idx');
  expect(fork.lost.map((entry) => [entry.kind, entry.name])).toEqual([['index', 't_a_b_idx']]);
  expect(fork.staleIndexes?.map((entry) => entry.name)).toEqual(['t_a_idx']);
  const merged = fork.merged.tables.find((table) => table.name === 't');
  expect(merged?.indexes.map((entry) => entry.name)).toEqual(['t_a_b_idx']);
  // The repair is the whole answer: the merged app against the merged sidecar diffs to nothing.
  const next = generateMigration({
    entities: [...widened, entity('u')],
    current: fork.merged,
    name: 'after merge',
    allowDestructive: true,
    rollingUnsafe: true,
  });
  expect(next.up.trim()).toBe('');
  const repaired = [...base, ...left, ...right].map((step) =>
    step.id === fork.newest ? { ...step, snapshot: fork.merged } : step,
  );
  expect(migrationFork(repaired)).toBeUndefined();
});
