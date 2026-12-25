// What a resource's filters ARE. Per filter shape: the operators a caller may name and the
// control the filter bar draws. One validator — the URL parser, the MCP list tool and a `scopes:`
// or `rows:` declaration all pass through it — so a predicate the admin sends a repo is one the
// resource derived, on a column that is not sealed, with a value of the column's own type.

import { adminColumnsOf, adminSealedColumnsOf } from './entity-columns';
import { AdminFilterInvalidError } from './errors';
import type { AdminField, AdminFilterKind } from './fields';
import { type AdminFilter, FILTER_OPS, type FilterOp } from './registry';
import type { AdminResource } from './resource';

/** The URL prefix of a filter parameter: `f.<field>` or `f.<field>.<op>`. */
export const FILTER_PREFIX = 'f.';

/** Per shape, the operators it answers. The FIRST is what a bare `f.<field>=` means. */
const OPS_BY_KIND: Readonly<Record<AdminFilterKind, readonly FilterOp[]>> = {
  text: ['contains', 'eq', 'neq', 'is-null'],
  exact: ['eq', 'neq', 'in', 'is-null'],
  choice: ['eq', 'neq', 'in', 'is-null'],
  boolean: ['eq'],
  range: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'is-null'],
  reference: ['eq', 'neq', 'in', 'is-null'],
};

/** The same table as a Map: a shape that is not one of the six has no operators, not a prototype's. */
const OPS: ReadonlyMap<string, readonly FilterOp[]> = new Map(Object.entries(OPS_BY_KIND));

/** The operators one field's filter answers; empty for a field with no filter shape. */
export function filterOpsOf(field: AdminField): readonly FilterOp[] {
  return field.filterKind === undefined ? [] : (OPS.get(field.filterKind) ?? []);
}

/** The parameter one filter is spelled as: the default operator is left off. */
export function filterParam(field: AdminField, op: FilterOp): string {
  return op === filterOpsOf(field)[0]
    ? `${FILTER_PREFIX}${field.name}`
    : `${FILTER_PREFIX}${field.name}.${op}`;
}

/** Every parameter spelling a resource answers — what a refusal names. */
export function knownFilterParams(resource: AdminResource): readonly string[] {
  return resource.filters.map((field) => `${FILTER_PREFIX}${field.name}`);
}

const isOp = (value: string): value is FilterOp =>
  (FILTER_OPS as readonly string[]).includes(value);

/** A value for a cause line: what was typed when it is text, its type when it is not. */
const shown = (value: unknown): string =>
  typeof value === 'string' ? `"${value}"` : `a ${value === null ? 'null' : typeof value}`;

const TRUTH: ReadonlyMap<unknown, boolean> = new Map<unknown, boolean>([
  ['true', true],
  ['false', false],
  [true, true],
  [false, false],
]);

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const LOCAL_MINUTE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
/** An instant names its offset. A bare local time has no zone, and the admin never invents one. */
const ZONED = /(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * A number as an operator types one: decimal digits, a sign, a point. `Number()` alone read a
 * blank as `0`, `0x10` as 16 and `1e3` as 1000 — a filter nobody asked for, answered as a list.
 */
const DECIMAL = /^-?\d+(?:\.\d+)?$/;

/**
 * The `YYYY-MM-DD` a value opens with names a day the calendar HAS. `Date` rolls `2026-02-30`
 * over to March 2nd without a word, so the shape test passed and the driver was handed a day
 * nobody typed.
 */
const onCalendar = (raw: string): boolean => {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw);
  if (match === null) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (month < 1 || month > 12 || day < 1) return false;
  return day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
};

/**
 * An instant → the ISO string a store compares. It names its zone — an offset or `Z` — or it is a
 * bare `YYYY-MM-DD`, that day's first instant in UTC. A zoneless time is refused: no store invents
 * a zone. What the audit stores and the audit URL read.
 */
export const instantOf = (raw: string): string | undefined => {
  if (!onCalendar(raw)) return undefined;
  const text = DATE.test(raw) ? `${raw}T00:00:00.000Z` : raw;
  if (!ZONED.test(text)) return undefined;
  const at = new Date(text);
  return Number.isNaN(at.getTime()) ? undefined : at.toISOString();
};

/**
 * A `datetime-local` control's value as the UTC its label states: `YYYY-MM-DDTHH:mm` gets its `Z`
 * HERE, the one place a form's minute is given a zone, and everything else is `instantOf`'s. A
 * list filter's range control and the audit trail's form post exactly that shape.
 */
export const utcFormInstantOf = (raw: string): string | undefined =>
  instantOf(LOCAL_MINUTE.test(raw) ? `${raw}Z` : raw);

interface Refusal {
  readonly cause: string;
}

type Scalar = string | number | boolean;

/** One value, as the column's own type — or why it is not one. */
function scalarOf(field: AdminField, raw: unknown): Scalar | Refusal {
  switch (field.filterKind) {
    case 'boolean': {
      const truth = TRUTH.get(raw);
      return truth ?? { cause: `takes true or false, got ${shown(raw)}` };
    }
    case 'range': {
      if (field.type === 'number') {
        const parsed =
          typeof raw === 'number'
            ? raw
            : typeof raw === 'string' && DECIMAL.test(raw)
              ? Number(raw)
              : NaN;
        return Number.isFinite(parsed) ? parsed : { cause: `takes a number, got ${shown(raw)}` };
      }
      if (typeof raw !== 'string') return { cause: `takes a date as text, got ${shown(raw)}` };
      if (field.type === 'date') {
        return DATE.test(raw) && onCalendar(raw)
          ? raw
          : { cause: `takes a YYYY-MM-DD date, got ${shown(raw)}` };
      }
      return (
        utcFormInstantOf(raw) ?? {
          cause: `takes a UTC instant (YYYY-MM-DDTHH:mm, or ISO-8601 with an offset), got ${shown(raw)}`,
        }
      );
    }
    case 'choice': {
      if (typeof raw !== 'string') return { cause: `takes one of its values, got ${shown(raw)}` };
      // An enum names its values; a locale or a zone column has no list to hold one against.
      if (field.values !== undefined && !field.values.includes(raw)) {
        return { cause: `takes one of ${field.values.join(', ')} — got ${shown(raw)}` };
      }
      return raw;
    }
    default:
      if (typeof raw === 'string') return raw;
      return typeof raw === 'number' && Number.isFinite(raw)
        ? String(raw)
        : { cause: `takes text, got ${shown(raw)}` };
  }
}

const isRefusal = (value: unknown): value is Refusal =>
  typeof value === 'object' && value !== null && 'cause' in value;

/** The kinds that hold whole numbers, whichever control draws them: a range, a text box, a key. */
const WHOLE_KINDS: ReadonlySet<string> = new Set(['integer', 'bigint']);
/** The entity's own spelling of one (`operand-value.ts`): what it accepts is never refused here. */
const WHOLE = /^\s*[+-]?\d+\s*$/;

/**
 * A number with a fraction, asked of a whole-number column — or one spelled so the entity reads it
 * as such (`1e1`). Text that is no number stays: it equals no row, as text that is no uuid does.
 */
const isFractionOf = (field: AdminField, value: Scalar): boolean => {
  if (!WHOLE_KINDS.has(field.columnKind ?? '')) return false;
  if (typeof value === 'number') return !Number.isInteger(value);
  return (
    typeof value === 'string' &&
    value.trim() !== '' &&
    !WHOLE.test(value) &&
    Number.isFinite(Number(value))
  );
};

/** One value of the field's own type, refused HERE: past it, the entity calls it a broken row. */
const checkedScalar = (field: AdminField, raw: unknown): Scalar | Refusal => {
  const value = scalarOf(field, raw);
  if (isRefusal(value) || !isFractionOf(field, value)) return value;
  return { cause: `takes a whole number, got ${typeof raw === 'number' ? raw : shown(raw)}` };
};

const filterValueOf = (
  field: AdminField,
  op: FilterOp,
  raw: unknown,
): AdminFilter['value'] | Refusal => {
  if (op === 'in') {
    const list: readonly unknown[] = Array.isArray(raw) ? raw : [raw];
    const out: string[] = [];
    for (const one of list) {
      const scalar = checkedScalar(field, one);
      if (isRefusal(scalar)) return scalar;
      out.push(String(scalar));
    }
    return out;
  }
  // A scalar operator given a repeated parameter reads the LAST one, as a form field does.
  const last: unknown = Array.isArray(raw) ? raw[raw.length - 1] : raw;
  if (op === 'is-null') {
    return TRUTH.get(last) ?? { cause: `takes true or false, got ${shown(last)}` };
  }
  return checkedScalar(field, last);
};

export interface AskedFilter {
  readonly field: string;
  /** Absent is the field's default operator — `contains` for text, `eq` for everything else. */
  readonly op?: string;
  readonly value: unknown;
}

/**
 * One filter a CALLER asked for — a URL parameter, an MCP argument — checked against what the
 * resource derives. Refused by name: the field when it is not a filter, the operator when the
 * field's shape has no meaning for it, the value when it is not the column's type.
 */
export function checkedFilter(resource: AdminResource, asked: AskedFilter): AdminFilter {
  const spelled = `${FILTER_PREFIX}${asked.field}${asked.op === undefined ? '' : `.${asked.op}`}`;
  const refuse = (cause: string, known: readonly string[]): never => {
    throw new AdminFilterInvalidError({ entity: resource.name, asked: spelled, cause, known });
  };
  const field = resource.filters.find((known) => known.name === asked.field);
  if (field === undefined) {
    return refuse('is not a filter of this resource', knownFilterParams(resource));
  }
  const ops = filterOpsOf(field);
  const op = asked.op ?? ops[0];
  if (op === undefined || !isOp(op) || !ops.includes(op)) {
    return refuse(
      `names an operator "${field.name}" does not answer`,
      ops.map((known) => filterParam(field, known)),
    );
  }
  const value = filterValueOf(field, op, asked.value);
  if (isRefusal(value)) return refuse(value.cause, [filterParam(field, op)]);
  return { field: field.name, op, value };
}

/**
 * Predicates the APP declared — a scope's `where`, a resource's `rows` — held to a narrower rule
 * than a caller's: any column of the entity may be named (the app knows which of its columns are
 * indexed), but never one that is not a column and never a sealed one, whose ciphertext no
 * predicate can be written against. A declared `contains` comes back `caseSensitive`.
 */
export function declaredFilters(
  resource: Pick<AdminResource, 'name' | 'entity'>,
  where: readonly AdminFilter[],
  declaredAs: string,
): readonly AdminFilter[] {
  // Through the one flattener: it is the only reader of a column's declaration, and its two lists
  // are exactly the two answers this needs — what may be named, and what is sealed.
  const open = adminColumnsOf(resource.entity).map((column) => column.name);
  const sealed = adminSealedColumnsOf(resource.entity).map((column) => column.name);
  for (const filter of where) {
    const refuse = (cause: string, known: readonly string[]): never => {
      throw new AdminFilterInvalidError({
        entity: resource.name,
        asked: `${declaredAs}: ${filter.field} ${filter.op}`,
        cause,
        known,
      });
    };
    if (sealed.includes(filter.field)) {
      refuse('names a sealed column, which no predicate can read', open);
    }
    if (!open.includes(filter.field)) refuse('names a field that is not a column', open);
    if (!isOp(filter.op)) refuse('names an operator the admin does not have', FILTER_OPS);
  }
  // Marked, so the read (`repo-entity.ts`) and the write (`row-scope-write.ts`) both keep a
  // declared `contains` exact — the case-insensitive one is for what an operator types.
  return where.map((filter) =>
    filter.op === 'contains' ? { ...filter, caseSensitive: true as const } : filter,
  );
}
