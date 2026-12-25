// What one form control holds, as TEXT: what it is drawn with, what a post carried for it, and the
// value that text means to the column. The widget draws from this file and the decode reads through
// it, so "the operator left it as it was" is one text compared with itself, for every kind of control.

import { numeric } from '@ultimat3/schema';
import type { AdminField } from './fields';
import { amountOf, amountText, redrawnAmount, writtenIn } from './money-text';
import { type WidgetContext, type WidgetProps, widgetProps } from './widget-value';

/** The text, and for money the two parts posted beside it. */
export interface ControlText {
  readonly text: string;
  /** Money only: the currency posted beside the amount. */
  readonly currency?: string;
  /** Money only: how the amount is written (`AmountText.scale` says it in full). */
  readonly scale?: string;
}

/** The posted name of a money field's currency, beside the minor-unit amount under the field's own. */
export const currencyFieldOf = (field: string): string => `${field}.currency`;

/** The posted name of how a money field's amount is written (`AmountText.scale`), hidden beside it. */
export const scaleFieldOf = (field: string): string => `${field}.scale`;

/** The posted name of the box that clears a stored secret, beside the input that replaces it. */
export const clearFieldOf = (field: string): string => `${field}.clear`;

/**
 * What a date control is RENDERED with: `<input type="date">` wants `YYYY-MM-DD`, `datetime-local`
 * wants `YYYY-MM-DDTHH:mm`.
 */
export const datetimeInputValue = (iso: string, precision: 'date' | 'instant'): string =>
  iso.slice(0, precision === 'date' ? 10 : 16);

/** The two spellings those controls take. A browser drops any other and posts an empty box. */
const BOXABLE = {
  date: /^\d{4}-\d{2}-\d{2}$/,
  instant: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/,
} as const;

/** A form post spells every line break CRLF, whatever the value held; a column's text holds LF. */
const lines = (text: string): string => text.replace(/\r\n?/g, '\n');

/**
 * A boolean column that takes NULL is a choice of three, never a box: an unticked box posts nothing,
 * so "unknown" and "no" would be one answer, and saving any other field would write the "no".
 */
export const isThreeState = (field: AdminField): boolean =>
  field.widget === 'checkbox' && field.nullable === true;

/**
 * The text one control is drawn with, read off the props its widget renders. `locale` is whose
 * notation an amount is written in; without one it is minor units.
 */
export function controlText(field: AdminField, props: WidgetProps, locale?: string): ControlText {
  switch (props.widget) {
    case 'number-input':
      return { text: props.value === null ? '' : String(props.value) };
    case 'money':
      return amountText(props.value, props.value?.currency ?? field.currency ?? '', locale);
    case 'checkbox':
      return { text: props.unset === true && isThreeState(field) ? '' : String(props.value) };
    case 'datetime': {
      const shown = props.value === null ? '' : datetimeInputValue(props.value, props.precision);
      // What the box cannot hold (a five-digit year) it shows, and posts, as empty.
      return { text: BOXABLE[props.precision].test(shown) ? shown : '' };
    }
    case 'upload':
      return { text: props.value?.url ?? '' };
    case 'secret-input':
      return { text: '' };
    default:
      return { text: lines(props.value ?? '') };
  }
}

/** The formatters a control's text never reaches: a date control edits UTC, a number its digits. */
const UNFORMATTED: WidgetContext = { timeZone: 'UTC', locale: 'en' };

/** The text the control of `field` is drawn with over a stored `value`. */
export const drawnText = (field: AdminField, value: unknown, locale?: string): ControlText =>
  controlText(field, widgetProps(field, value, UNFORMATTED), locale);

/** The same, in the notation `given` was posted in: what it would say had nobody touched it. */
export const drawnLike = (field: AdminField, value: unknown, given: ControlText): ControlText =>
  drawnText(field, value, writtenIn(given));

/** What a refused post is drawn with again: exactly what was typed, or `undefined` for the stored value. */
export const redrawnText = (
  field: AdminField,
  typed: ControlText,
  locale: string,
): ControlText | undefined => (field.widget === 'money' ? redrawnAmount(typed, locale) : typed);

/** One control's whole answer. An empty amount has no currency or scale to differ by. */
export const partsOf = (said: ControlText): readonly string[] =>
  said.text === '' ? [''] : [said.text, said.currency ?? '', said.scale ?? ''];

/** Whether two texts of one control say the same thing. */
export const sameText = (a: ControlText, b: ControlText): boolean => {
  const other = partsOf(b);
  return partsOf(a).every((part, index) => part === other[index]);
};

type Posted = Readonly<Record<string, unknown>>;

/** The last value a posted name carried, as text. A repeated name arrives as a list. */
export const posted = (form: Posted, name: string): string | undefined => {
  if (!Object.hasOwn(form, name)) return undefined;
  const value = form[name];
  const last: unknown = Array.isArray(value) ? value[value.length - 1] : value;
  return typeof last === 'string' ? last : undefined;
};

/**
 * What a post carried for one control, or `undefined` when it carried nothing: every control but an
 * unticked box posts its name, so nothing posted is a control the form did not have.
 */
export function givenText(field: AdminField, form: Posted): ControlText | undefined {
  const raw = posted(form, field.name);
  if (field.widget === 'checkbox') {
    if (isThreeState(field)) {
      return raw === undefined ? undefined : { text: raw === '' || raw === 'false' ? raw : 'true' };
    }
    // An unchecked box posts nothing at all, so absence IS the answer for a checkbox.
    return { text: String(raw !== undefined && raw !== 'false') };
  }
  if (raw === undefined) return undefined;
  if (field.widget !== 'money') return { text: lines(raw) };
  const scale = posted(form, scaleFieldOf(field.name));
  return {
    text: raw,
    currency: posted(form, currencyFieldOf(field.name)) ?? field.currency ?? '',
    ...(scale === undefined || scale === '' ? {} : { scale }),
  };
}

/** The widgets whose value is not text: an empty box of one is no value, never `''`. */
const TYPED: ReadonlySet<AdminField['widget']> = new Set([
  'money',
  'number-input',
  'datetime',
  'json-editor',
]);

/**
 * Empty is "no value" for a column that may hold none, and the empty string for a required TEXT
 * one — so the schema refuses it in its own words. A typed widget has no empty string: `''` in a
 * money field reached the widget on the 422 re-render and was refused as "money value is a
 * string", a 500 where the form's own issue belonged.
 */
const blank = (field: AdminField): unknown =>
  field.required && !TYPED.has(field.widget) ? '' : null;

/**
 * Schema's own decimal reader, never `Number(raw)`: that reads hex, binary and octal too, so `0x10`
 * in a money box was stored as `minor: 16`. Anything else is handed on as typed for the schema to
 * refuse against the field. Whitespace never reaches here — `meaningOf` blanks it first.
 */
const numberOf = (raw: string): unknown => numeric(raw) ?? raw;

/** The widgets that hold a number: a box of only whitespace is as empty as `''` for them. */
const NUMERIC: ReadonlySet<AdminField['widget']> = new Set(['money', 'number-input']);

const jsonOf = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    // Left as typed: the schema names the field, which a thrown SyntaxError would not.
    return raw;
  }
};

/**
 * `datetime-local` text → the UTC instant the control says it is, or the text as typed. Both an
 * Invalid Date and a rolled-over one (`02-30` read as `03-02`) fail the round trip back to the
 * minutes that were posted, so neither reaches the schema in place of what the operator wrote.
 */
const instantOf = (raw: string): unknown => {
  const minutes = raw.slice(0, 16);
  const at = new Date(`${minutes}:00.000Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString() === `${minutes}:00.000Z` ? at : raw;
};

/**
 * The value one control's text means. It converts and never validates: text that will not convert is
 * handed on as it was typed, so the schema refuses it in its own words against the field.
 */
export function meaningOf(field: AdminField, given: ControlText): unknown {
  const raw = given.text;
  if (field.widget === 'checkbox') return raw === '' ? null : raw === 'true';
  // `Number(' ')` is 0, so a space in an untouched optional number box was a write of 0 over a
  // stored null — a change the audit diff then attributed to the operator.
  if (raw === '' || (NUMERIC.has(field.widget) && raw.trim() === '')) return blank(field);
  switch (field.widget) {
    case 'number-input':
      return numberOf(raw);
    case 'money':
      return amountOf(given);
    case 'datetime':
      // `datetime-local` posts `YYYY-MM-DDTHH:mm` and the control says UTC beside the box; a
      // calendar date stays the `YYYY-MM-DD` string its column holds.
      return field.type === 'date' ? raw : instantOf(raw);
    case 'json-editor':
      return jsonOf(raw);
    default:
      // The column decides what the text is, not the control: a foreign key is drawn as a picker of
      // ids whatever it holds, and an `integer()` one refused every id the picker posted.
      return field.columnKind === 'integer' ? numberOf(raw) : raw;
  }
}
