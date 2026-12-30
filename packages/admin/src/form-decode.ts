// A posted form → the typed input the entity's schema judges, field by field through the control
// that drew each one (`control-text.ts`). An EDIT writes what the operator changed and nothing else:
// a control posted back as it was drawn is left out of the patch, so no save rewrites — or audits —
// a column nobody touched.

import { keyedFingerprint } from '@ultimat3/core';
import {
  type ControlText,
  clearFieldOf,
  drawnLike,
  drawnText,
  givenText,
  meaningOf,
  partsOf,
  posted,
  sameText,
} from './control-text';
import { adminColumnsOf } from './entity-columns';
import type { AdminField } from './fields';
import { amountProblem } from './money-text';
import type { AdminRow } from './registry';
import type { AdminResource } from './resource';
import { fieldsFor } from './resource-layout';
import type { ValidationIssue } from './validate';

type Posted = Readonly<Record<string, unknown>>;

/** The posted name of what an edit form was drawn with, beside `_version`. Never a column. */
export const DRAWN_FIELD = '_drawn';

const printOf = (drawn: ControlText): string => keyedFingerprint(partsOf(drawn), 'admin.drawn');

/**
 * What each control of an edit form is drawn with over `row`, one fingerprint per field, posted back
 * hidden. It is what tells "untouched" apart from "changed" once the row has moved on: against the
 * row as it is NOW, a box nobody touched looks like an edit back to the old value. `locale` is the
 * one the form is drawn in: an amount's text is that locale's.
 */
export function drawnPrints(resource: AdminResource, row: AdminRow, locale: string): string {
  return JSON.stringify(
    Object.fromEntries(
      fieldsFor(resource.formFields, 'edit').map((field) => [
        field.name,
        printOf(drawnText(field, row[field.name], locale)),
      ]),
    ),
  );
}

/** The posted fingerprints, or `null` for a form that carried none (or nothing readable). */
const postedPrints = (form: Posted): ReadonlyMap<string, unknown> | null => {
  const raw = posted(form, DRAWN_FIELD);
  if (raw === undefined) return null;
  try {
    const held: unknown = JSON.parse(raw);
    return typeof held === 'object' && held !== null ? new Map(Object.entries(held)) : null;
  } catch {
    return null;
  }
};

export interface ReadForm {
  /** Every value to write, typed. On an edit, of the touched fields alone. */
  readonly input: Readonly<Record<string, unknown>>;
  /** The same fields as they were typed: what a refused form is drawn with again. Never a secret. */
  readonly typed: ReadonlyMap<string, ControlText>;
  /**
   * The sealed columns whose clear box was ticked. A list of its own because an empty secret box
   * says "unchanged": no value of the input could mean this without an untouched form meaning it too.
   */
  readonly clear: readonly string[];
}

/** The sealed columns an edit form offers to clear: a NOT NULL one has nothing to be cleared to. */
export const clearableSecrets = (
  resource: Pick<AdminResource, 'secretFields'>,
): readonly AdminField[] =>
  fieldsFor(resource.secretFields, 'edit').filter((field) => field.nullable === true);

/**
 * Every field the form rendered, decoded. A sealed column rides along as the string that was
 * typed — `crud.ts` drops an empty one, which is what makes an untouched box mean "unchanged".
 *
 * `before` is the row an EDIT form was rendered from. A create has none, and writes every field.
 */
export function readForm(resource: AdminResource, form: Posted, before?: AdminRow): ReadForm {
  const input: Record<string, unknown> = {};
  const typed = new Map<string, ControlText>();
  const prints = before === undefined ? null : postedPrints(form);

  const untouched = (field: AdminField, given: ControlText, row: AdminRow): boolean => {
    const print = prints?.get(field.name);
    return print === undefined
      ? sameText(given, drawnLike(field, row[field.name], given))
      : print === printOf(given);
  };

  for (const field of fieldsFor(resource.formFields, before === undefined ? 'create' : 'edit')) {
    const given = givenText(field, form);
    if (before !== undefined) {
      // Not on the form that was posted, so not a change: nothing was asked about it.
      if (given === undefined) continue;
      if (prints !== null && !prints.has(field.name) && !Object.hasOwn(form, field.name)) continue;
      if (untouched(field, given, before)) continue;
    }
    const said = given ?? { text: '' };
    typed.set(field.name, said);
    input[field.name] = meaningOf(field, said);
  }
  for (const field of resource.secretFields) input[field.name] = posted(form, field.name) ?? '';
  const clear =
    before === undefined
      ? []
      : clearableSecrets(resource)
          .map((field) => field.name)
          .filter((name) => posted(form, clearFieldOf(name)) !== undefined);
  return { input, typed, clear };
}

/**
 * The issues a refused form is drawn with. An amount nobody could read is named at its own box, with
 * the reason it was refused for, in place of what the schema says of it: an entity's decode stops at the first
 * column it cannot take and names none (`path: ''`), so its answer was an internal error over a form
 * with nothing marked.
 */
export function formIssues(
  resource: AdminResource,
  issues: readonly ValidationIssue[],
  typed: ReadonlyMap<string, ControlText>,
  /** The one the form is drawn in again: the refusal names the notation its boxes read. */
  locale: string,
): readonly ValidationIssue[] {
  const unread = resource.formFields.flatMap((field): readonly ValidationIssue[] => {
    const given = field.widget === 'money' ? typed.get(field.name) : undefined;
    if (given === undefined || given.text.trim() === '') return [];
    const problem = amountProblem(given, locale);
    return problem === undefined ? [] : [{ path: field.name, ...problem }];
  });
  if (unread.length === 0) return issues;
  return [...unread, ...issues.filter((issue) => issue.path !== '')];
}

/** The input half of `readForm` — what `crud.ts` is handed. */
export const decodeForm = (
  resource: AdminResource,
  form: Posted,
  before?: AdminRow,
): Readonly<Record<string, unknown>> => readForm(resource, form, before).input;

/**
 * What a create form is drawn with: each column's declared literal default. Drawn, so what is saved
 * is what the operator was shown — a `.default(true)` drawn as an unticked box was stored `false`.
 */
export const newRowValues = (resource: AdminResource): AdminRow =>
  Object.fromEntries(
    adminColumnsOf(resource.entity).flatMap((column) =>
      column.defaultValue === undefined ? [] : [[column.name, column.defaultValue] as const],
    ),
  );
