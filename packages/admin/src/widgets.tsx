// The one widget dispatch. List cells, detail rows, and form inputs all render through this
// switch, so money is a Money widget and a timestamp is a DateTime widget with a zone in
// every one of those places — there is no second place to get it wrong.

import type { JSX } from '@solidjs/web';
import { REDACTED, safeUrl } from '@ultimat3/core';
import { isMiss, registeredLocales, t } from '@ultimat3/i18n';
import {
  Badge,
  Checkbox,
  DateTime,
  type DateTimeFormatter,
  type FieldControl,
  Input,
  Money,
  Select,
  Textarea,
} from '@ultimat3/ui';
import {
  type ControlText,
  controlText,
  currencyFieldOf,
  isThreeState,
  meaningOf,
  redrawnText,
  scaleFieldOf,
} from './control-text';
import type { AdminField } from './fields';
import { writtenIn } from './money-text';
import { type WidgetContext, type WidgetProps, widgetProps } from './widget-value';

export interface WidgetInput {
  readonly field: AdminField;
  readonly value: unknown;
  readonly ctx: WidgetContext;
  /** `read` renders a value, `edit` renders a control. */
  readonly mode: 'read' | 'edit';
  /** Id and description wiring from the surrounding `<Field>`, when there is one. */
  readonly control?: FieldControl;
  readonly onInput?: (field: string, value: unknown) => void;
  /**
   * What a refused post carried for this control: drawn again exactly as it was typed, over the
   * stored `value`. A typed amount that is no number has no `value` spelling to be drawn from.
   */
  readonly typed?: ControlText | undefined;
}

const emit = (input: WidgetInput, value: unknown): void => {
  input.onInput?.(input.field.name, value);
};

/** The part of a `FieldControl` every ui control accepts. Empty when rendered bare. */
interface ControlWiring {
  readonly id?: string | undefined;
  readonly 'aria-describedby'?: string | undefined;
  readonly 'aria-invalid'?: boolean | undefined;
  readonly required?: boolean | undefined;
}

const wiring = (control: FieldControl | undefined): ControlWiring =>
  control === undefined
    ? {}
    : {
        id: control.id,
        'aria-describedby': control['aria-describedby'],
        'aria-invalid': control['aria-invalid'],
        required: control.required,
      };

/**
 * A `date` column has no time of day, and ui's default formatter always renders one. A
 * rendered midnight is wrong in every zone but the one the value was stored in.
 *
 * `'UTC'`, never `options.zone`: a calendar date is zone-INDEPENDENT by construction — the value
 * is `YYYY-MM-DD` and the spec parses it as UTC midnight (`date-time-view.ts` says so where it
 * refuses an offsetless date-TIME). Formatting that instant in the viewer's zone moves it: an
 * `effective_on` of `2026-08-18` read as `Aug 17, 2026` for every operator west of Greenwich,
 * which is the exact bug `date()` exists to prevent — measured under `TZ=America/Los_Angeles`.
 * The instant branch keeps `options.zone`, because an instant genuinely has one.
 */
export const formatCalendarDate: DateTimeFormatter = (at, options) =>
  new Intl.DateTimeFormat(options.locale, {
    timeZone: 'UTC',
    dateStyle: 'medium',
  }).format(at);

/**
 * An enum value's label: its translation when the catalog has one, the value itself when it does
 * not. The value is an identifier the ENTITY declares (`public`, `draft`), so showing it is true;
 * a `⟦admin.posts.field.audience.option.public⟧` in every cell of a derived list is not, and the
 * key is built at runtime, so no i18n gate could have asked the app for it.
 */
export const optionLabel = (field: AdminField, value: string): string => {
  const label = t(`${field.labelKey}.option.${value}`);
  return isMiss(label) ? value : label;
};

/** Read-mode rendering of already-guarded props. Never formats; the widgets do that. */
function readView(props: WidgetProps, field: AdminField, ctx: WidgetContext): JSX.Element {
  switch (props.widget) {
    case 'money':
      return props.value === null ? (
        <span>{t('admin.value.empty')}</span>
      ) : (
        // The ACTOR's locale, handed over: ui's own default is the document's, and an operator
        // whose dashboard is otherwise in their language read every amount and date in another.
        <Money value={props.value} locale={ctx.locale} />
      );
    case 'datetime':
      return props.value === null ? (
        <span>{t('admin.value.empty')}</span>
      ) : (
        <DateTime
          value={props.value}
          locale={ctx.locale}
          timeZone={props.timeZone}
          format={props.precision === 'date' ? formatCalendarDate : undefined}
        />
      );
    case 'checkbox':
      if (props.unset === true) return <span>{t('admin.value.empty')}</span>;
      return <span>{t(props.value ? 'admin.value.true' : 'admin.value.false')}</span>;
    case 'select':
      // A value from a closed set is a state, and a state reads as a badge. Only an enum: a
      // locale or a zone is an identifier, and stays text.
      if (props.value === null) return <span>{t('admin.value.empty')}</span>;
      return field.type === 'enum' ? (
        <Badge>{optionLabel(field, props.value)}</Badge>
      ) : (
        <span>{optionLabel(field, props.value)}</span>
      );
    case 'json-editor':
      return <pre class="x-admin-json">{props.value}</pre>;
    case 'reference': {
      if (props.value === null) return <span>{t('admin.value.empty')}</span>;
      // The target's label when the page read it, the id when it did not — a row this actor may
      // not see keeps its id and gains no name.
      const shown = props.label ?? props.value;
      // `ctx.hrefFor` or nothing. The route table lives on `AdminApp`; this file only ever knew
      // the target entity's NAME, and turning that into a URL by appending an `s` is a guess.
      const href = ctx.hrefFor?.(props.entity, props.value) ?? null;
      return href === null ? <span>{shown}</span> : <a href={href}>{shown}</a>;
    }
    case 'upload':
      return props.value === null ? (
        <span>{t('admin.value.empty')}</span>
      ) : (
        <a href={safeUrl(props.value.url, 'href') ?? undefined}>{props.value.name}</a>
      );
    case 'secret-input':
      // Nothing to show, by type: `WidgetProps` carries no value for a sealed column.
      return <span>{t('admin.value.sealed')}</span>;
    default:
      return <span>{String(props.value ?? '')}</span>;
  }
}

interface Choice {
  readonly value: string;
  readonly label: string;
}

/**
 * A select's options over the value it holds. A native select with nothing marked submits its FIRST
 * option, so a value the list does not carry was replaced by one nobody chose. "None" is an option
 * where the field may be empty and an unsubmittable prompt where it may not; a held value the list
 * no longer offers is one more option, as itself.
 */
function choices(
  field: AdminField,
  held: string,
  offered: readonly Choice[],
): { readonly value: string; readonly placeholder?: string; readonly options: readonly Choice[] } {
  const none = t('admin.value.empty');
  return {
    value: held,
    ...(field.required && held === '' ? { placeholder: none } : {}),
    options: [
      ...(field.required ? [] : [{ value: '', label: none }]),
      ...offered,
      ...stray(held, held, offered),
    ],
  };
}

/** The held value as an option of its own, when the offered ones do not include it. */
const stray = (held: string, label: string, offered: readonly Choice[]): readonly Choice[] =>
  held === '' || offered.some((one) => one.value === held) ? [] : [{ value: held, label }];

function editView(props: WidgetProps, input: WidgetInput, drawn: ControlText): JSX.Element {
  const disabled = input.field.readOnly;
  const shared = wiring(input.control);
  const held = drawn.text;
  const area = (): JSX.Element => (
    <Textarea
      {...shared}
      name={props.field}
      value={held}
      disabled={disabled}
      onInput={(event) => emit(input, event.currentTarget.value)}
    />
  );
  switch (props.widget) {
    case 'textarea':
      return area();
    case 'number-input':
      // `inputmode` on a text field, never `type="number"`: a locale decimal separator has to
      // survive the round trip, and the entity's schema is what decides it is a number.
      return (
        <Input
          {...shared}
          name={props.field}
          inputmode="decimal"
          value={held}
          disabled={disabled}
          onInput={(event) => {
            const next = event.currentTarget.value;
            emit(input, next === '' ? null : Number(next));
          }}
        />
      );
    case 'money': {
      // Typed as the list shows it, `19.99` or `19,99`: `drawn` says in whose notation, and the
      // decode reads it by the same (`money-text.ts`). What leaves the form is `{ minor, currency }`.
      const currency = props.value?.currency ?? input.field.currency ?? '';
      const minorAt = writtenIn(drawn) === undefined ? props.value?.scale : undefined;
      // The other half of the value, posted beside the amount: a known currency rides hidden, an
      // unknown one is asked for — money is always both.
      return [
        <Input
          {...shared}
          name={props.field}
          inputmode="decimal"
          value={held}
          // Minor units are drawn only where the currency's places are unknown, and say so.
          suffix={minorAt === undefined ? currency : `${currency} ×10^-${String(minorAt)}`}
          disabled={disabled}
          onInput={(event) =>
            emit(
              input,
              meaningOf(input.field, { ...drawn, currency, text: event.currentTarget.value }),
            )
          }
        />,
        currency === '' ? (
          <Input
            name={currencyFieldOf(props.field)}
            maxlength={3}
            value={drawn.currency ?? ''}
            placeholder={t('admin.value.currency')}
            disabled={disabled}
          />
        ) : (
          <input type="hidden" name={currencyFieldOf(props.field)} value={currency} />
        ),
        drawn.scale === undefined ? null : (
          <input type="hidden" name={scaleFieldOf(props.field)} value={drawn.scale} />
        ),
      ];
    }
    case 'checkbox':
      if (isThreeState(input.field)) {
        return (
          <Select
            {...shared}
            name={props.field}
            disabled={disabled}
            {...choices(input.field, held, [
              { value: 'true', label: t('admin.value.true') },
              { value: 'false', label: t('admin.value.false') },
            ])}
            onChange={(event) => {
              const next = event.currentTarget.value;
              emit(input, next === '' ? null : next === 'true');
            }}
          />
        );
      }
      return (
        <Checkbox
          {...shared}
          // On a box `required` means "must be ticked": a NOT NULL boolean could not be saved false.
          required={undefined}
          label={t(input.field.labelKey)}
          name={props.field}
          checked={held === 'true'}
          disabled={disabled}
          onChange={(event) => emit(input, event.currentTarget.checked)}
        />
      );
    case 'select':
      return (
        <Select
          {...shared}
          name={props.field}
          disabled={disabled}
          {...choices(
            input.field,
            held,
            props.options.map((option) => ({ value: option.value, label: t(option.labelKey) })),
          )}
          onChange={(event) => emit(input, event.currentTarget.value)}
        />
      );
    case 'datetime':
      // The stored value is the UTC instant, so the control edits UTC and says so beside the
      // box: an operator editing a timestamp must know which zone they typed it in.
      return (
        <Input
          {...shared}
          name={props.field}
          type={props.precision === 'date' ? 'date' : 'datetime-local'}
          value={held}
          suffix={props.precision === 'date' ? undefined : 'UTC'}
          disabled={disabled}
          onInput={(event) => emit(input, event.currentTarget.value)}
        />
      );
    case 'timezone-picker':
      return (
        <Select
          {...shared}
          name={props.field}
          disabled={disabled}
          {...choices(
            input.field,
            held,
            ianaZones().map((zone) => ({ value: zone, label: zone })),
          )}
          onChange={(event) => emit(input, event.currentTarget.value)}
        />
      );
    case 'locale-picker':
      return (
        <Select
          {...shared}
          name={props.field}
          disabled={disabled}
          {...choices(
            input.field,
            held,
            locales().map((locale) => ({ value: locale, label: locale })),
          )}
          onChange={(event) => emit(input, event.currentTarget.value)}
        />
      );
    case 'json-editor':
      return (
        <Textarea
          {...shared}
          class="x-admin-json"
          name={props.field}
          value={held}
          disabled={disabled}
          onInput={(event) => emit(input, event.currentTarget.value)}
        />
      );
    case 'reference':
      // A small target is a `<select>` of its rows, by label. A large one is the id in a text
      // box, with its label and the target's lookup beside it — both work with scripting off.
      if (props.options !== null) {
        const offered = props.options.map((one) => ({ value: one.id, label: one.label }));
        return (
          <Select
            {...shared}
            name={props.field}
            value={held}
            disabled={disabled}
            options={[
              { value: '', label: t('admin.value.empty') },
              ...offered,
              // The row in hand may point at one this operator may not see, or one since deleted.
              ...stray(held, props.label ?? held, offered),
            ]}
            onChange={(event) => emit(input, event.currentTarget.value)}
          />
        );
      }
      return [
        <Input
          {...shared}
          name={props.field}
          value={held}
          disabled={disabled}
          suffix={props.label ?? undefined}
          onInput={(event) => emit(input, event.currentTarget.value)}
        />,
        props.lookupHref === null ? null : (
          <a href={props.lookupHref} target="_blank" rel="noopener">
            {t('admin.filter.find')}
          </a>
        ),
      ];
    case 'secret-input':
      // Write-only: never a `value`, and `new-password` so a browser offers no saved credential
      // of the operator's own. Empty on an edit means "unchanged" (`form-decode.ts`).
      return <Input {...shared} name={props.field} type="password" autocomplete="new-password" />;
    default:
      // A one-line box drops the line breaks of the value it is given, and posts it without them.
      if (held.includes('\n')) return area();
      return (
        <Input
          {...shared}
          name={props.field}
          value={held}
          disabled={disabled}
          onInput={(event) => emit(input, event.currentTarget.value)}
        />
      );
  }
}

/** `Intl.supportedValuesOf` is the runtime's own IANA list — never a bundled copy. */
function ianaZones(): readonly string[] {
  const intl = Intl as { supportedValuesOf?: (key: 'timeZone') => readonly string[] };
  return intl.supportedValuesOf?.('timeZone') ?? ['UTC'];
}

/**
 * The locales THIS APP registered — never a bundled copy, the same rule `ianaZones` above states
 * one line up for IANA zones.
 *
 * It was `['en','es','de','fr','pt','ja']`: an app registering `it` could not pick it, and an app
 * with only `en` and `fr` was offered four locales every user-facing string of which it renders
 * `⟦key⟧` for. `@ultimat3/i18n` is tier 1 and already imported here for `t`.
 *
 * No fallback, deliberately: an app with no catalog registered has no locale to offer, and
 * inventing one is the admin declaring something the app did not. `x i18n check` refuses that app.
 */
function locales(): readonly string[] {
  return registeredLocales();
}

export function Widget(input: WidgetInput): JSX.Element {
  const { field, typed } = input;
  // A `sensitive` field is a mark wherever it is read, a declared list column included. A sealed one
  // has a view of its own, which says so.
  if (input.mode === 'read' && field.sensitive && field.widget !== 'secret-input') {
    return <span>{REDACTED}</span>;
  }
  // A typed reference is a row of its own: its label is that row's, not the stored one's.
  const value = typed !== undefined && field.widget === 'reference' ? typed.text : input.value;
  const props = widgetProps(field, value, input.ctx);
  return input.mode === 'read'
    ? readView(props, field, input.ctx)
    : editView(
        props,
        input,
        (typed && redrawnText(field, typed, input.ctx.locale)) ??
          controlText(field, props, input.ctx.locale),
      );
}
