// TEST-ONLY. One DDL statement after another, drawn by a seed from what the database holds just then and
// a few names that two branches are likely to pick both. Not each of them runs: the database says.

import { assert } from '@ultimat3/core';

/** What a statement can name: read off the catalog between two of them. */
export interface Standing {
  readonly schema: string;
  readonly name: string;
  readonly kind: 'r' | 'i' | 'v' | 'm';
  readonly columns: readonly string[];
  readonly constraints: readonly string[];
}

export type Random = () => number;

/** `mulberry32`: the same numbers of the same seed, on every machine. */
export function randomOf(seed: number): Random {
  let at = seed >>> 0;
  return () => {
    at = (at + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(at ^ (at >>> 15), at | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const COLUMNS = ['id', 'slug', 'title', 'Kind'];
const TABLES = ['posts', 'notes', 'articles'];
/** Of one namespace, so of one pool: the names Postgres generates are among them. */
const RELATIONS = [...TABLES, 'v', 'w', 'i', 'j', 'Big', 'posts_slug_idx', 'posts_slug_key'];
const CONSTRAINTS = ['c', 'k', 'i', 'posts_pkey', 'posts_slug_key', 'posts_slug_check'];

export class Draw {
  readonly #random: Random;
  readonly #standing: readonly Standing[];
  /**
   * Whether a constraint may stand without a name. In a branch each has one, as `x db gen` writes it:
   * of two that Postgres names alike, the second is `…_key1`, and no sidecar of either branch says so.
   */
  readonly unnamed: boolean;

  constructor(random: Random, standing: readonly Standing[], unnamed: boolean) {
    this.#random = random;
    this.#standing = standing;
    this.unnamed = unnamed;
  }

  chance(of: number): boolean {
    return this.#random() < of;
  }

  one<T>(from: readonly T[]): T {
    const picked = from[Math.floor(this.#random() * from.length)];
    assert(
      picked !== undefined,
      'a draw has nothing to draw from',
      'give one() a list that is not empty',
    );
    return picked;
  }

  /** As one may write it: bare where it can be, in any case, or quoted. */
  name(name: string): string {
    if (name !== name.toLowerCase() || this.chance(0.3)) return `"${name}"`;
    return this.chance(0.1) ? name.toUpperCase() : name;
  }

  at({ schema, name }: { readonly schema: string; readonly name: string }): string {
    return schema === 'public' && this.chance(0.8)
      ? this.name(name)
      : `${this.name(schema)}.${this.name(name)}`;
  }

  /** A relation that is there; where the statement asks first, one that may not be. */
  target(kinds: readonly Standing['kind'][], asks: boolean): Standing {
    const there = this.#standing.filter((each) => kinds.includes(each.kind));
    if (there.length > 0 && !(asks && this.chance(0.3))) return this.one(there);
    const nowhere = { kind: 'r' as const, columns: COLUMNS, constraints: CONSTRAINTS };
    return { ...this.newName(), ...nowhere };
  }

  newName(pool = RELATIONS): { readonly schema: string; readonly name: string } {
    return { schema: this.chance(0.75) ? 'public' : 'app', name: this.one(pool) };
  }

  column = (of: Standing, asks = false): string =>
    this.one(asks && this.chance(0.3) ? COLUMNS : of.columns.length > 0 ? of.columns : COLUMNS);

  newColumn = (): string => this.one(COLUMNS);
  newConstraint = (): string => this.one(CONSTRAINTS);
  newRelation = (): string => this.one(RELATIONS);
}

type Make = (draw: Draw) => string;

const guard = (asks: boolean, words: string): string => (asks ? `${words} ` : '');

const ruleOf = (draw: Draw, column: string): string =>
  draw.one([
    `unique (${draw.name(column)})`,
    `unique (${draw.name(column)})`,
    `check (${draw.name(column)} <> '')`,
    `check (${draw.name(column)} <> '')`,
    `primary key (${draw.name(column)})`,
  ]);

const named = (draw: Draw, rule: string): string =>
  !draw.unnamed || draw.chance(0.6)
    ? `constraint ${draw.name(draw.newConstraint())} ${rule}`
    : rule;

const createTable: Make = (draw) => {
  const asks = draw.chance(0.25);
  const columns = COLUMNS.filter((name) => name === 'id' || draw.chance(0.6));
  const written = columns.map((name) => {
    const own =
      draw.unnamed && draw.chance(0.15)
        ? draw.one([' unique', ' primary key', " check (id <> 'x')"])
        : '';
    return `${draw.name(name)} text${own}`;
  });
  const rules = draw.chance(0.3) ? [named(draw, ruleOf(draw, draw.one(columns)))] : [];
  const at = draw.at(draw.newName(draw.chance(0.85) ? TABLES : RELATIONS));
  return `create table ${guard(asks, 'if not exists')}${at} (${[...written, ...rules].join(', ')})`;
};

/** One clause of an `alter table`, of those that may stand beside another. */
function clauseOf(draw: Draw, table: Standing): string {
  const asks = draw.chance(0.25);
  const column = draw.column(table, asks);
  const held = table.constraints.length > 0 && !(asks && draw.chance(0.4));
  const constraint = held ? draw.one(table.constraints) : draw.newConstraint();
  const unique = draw.unnamed && draw.chance(0.15) ? ' unique' : '';
  return draw.one([
    () => `add column ${guard(asks, 'if not exists')}${draw.name(draw.newColumn())} text${unique}`,
    () => `drop column ${guard(asks, 'if exists')}${draw.name(column)}`,
    () => `add ${named(draw, ruleOf(draw, column))}`,
    () => `add ${named(draw, ruleOf(draw, column))}`,
    () => `drop constraint ${guard(asks, 'if exists')}${draw.name(constraint)}`,
    () => `drop constraint ${guard(asks, 'if exists')}${draw.name(constraint)}`,
  ])();
}

const alterTable: Make = (draw) => {
  const asks = draw.chance(0.25);
  const table = draw.target(['r'], asks);
  const opening = `alter table ${guard(asks, 'if exists')}${draw.at(table)}`;
  const constraint =
    table.constraints.length > 0 ? draw.one(table.constraints) : draw.newConstraint();
  return draw.one([
    () => `${opening} rename to ${draw.name(draw.one(TABLES))}`,
    () =>
      `${opening} rename ${draw.chance(0.5) ? 'column ' : ''}${draw.name(draw.column(table))} to ${draw.name(draw.newColumn())}`,
    () =>
      `${opening} rename constraint ${draw.name(constraint)} to ${draw.name(draw.newConstraint())}`,
    () => `${opening} ${clauseOf(draw, table)}`,
    () => `${opening} ${clauseOf(draw, table)}`,
    () => `${opening} ${clauseOf(draw, table)}, ${clauseOf(draw, table)}`,
  ])();
};

const createIndex: Make = (draw) => {
  const table = draw.target(['r', 'r', 'm'], false);
  const columns = [...new Set([draw.column(table), draw.column(table)])].slice(
    draw.chance(0.8) ? -1 : 0,
  );
  const isNamed = draw.chance(0.6);
  const asks = isNamed && draw.chance(0.25);
  const name = isNamed ? `${draw.name(draw.newRelation())} ` : '';
  const unique = draw.chance(0.2) ? 'unique ' : '';
  const keys = columns.map((column) => draw.name(column)).join(', ');
  return `create ${unique}index ${guard(asks, 'if not exists')}${name}on ${draw.at(table)} (${keys})`;
};

const createView: Make = (draw) => {
  const table = draw.target(['r'], false);
  const kind = draw.chance(0.6) ? 'materialized ' : '';
  const asks = kind !== '' && draw.chance(0.25);
  const at = draw.at(draw.newName());
  const body = draw.chance(0.7)
    ? `select ${draw.name(draw.column(table))} as id from ${draw.at(table)}`
    : "select 'a'::text as id";
  return `create ${kind}view ${guard(asks, 'if not exists')}${at} as ${body}`;
};

const dropOf =
  (word: string, kinds: readonly Standing['kind'][]): Make =>
  (draw) => {
    const asks = draw.chance(0.3);
    return `drop ${word} ${guard(asks, 'if exists')}${draw.at(draw.target(kinds, asks))}`;
  };

const renameOf =
  (word: string, kinds: readonly Standing['kind'][]): Make =>
  (draw) => {
    const asks = draw.chance(0.25);
    const from = draw.at(draw.target(kinds, asks));
    return `alter ${word} ${guard(asks, 'if exists')}${from} rename to ${draw.name(draw.newRelation())}`;
  };

const STATEMENTS: readonly Make[] = [
  createTable,
  createTable,
  alterTable,
  alterTable,
  alterTable,
  alterTable,
  createIndex,
  createIndex,
  createIndex,
  createView,
  dropOf('table', ['r']),
  dropOf('index', ['i']),
  dropOf('view', ['v']),
  dropOf('materialized view', ['m']),
  renameOf('index', ['i']),
  renameOf('index', ['i']),
  renameOf('view', ['v']),
  renameOf('materialized view', ['m']),
];

export function statementFor(
  random: Random,
  standing: readonly Standing[],
  unnamed: boolean,
): string {
  const draw = new Draw(random, standing, unnamed);
  // Nothing is changed where nothing is.
  const isEmpty = !standing.some((each) => each.kind === 'r');
  return isEmpty ? createTable(draw) : draw.one(STATEMENTS)(draw);
}
