// Create/edit form, as a native `<form method="post">`. Fields, labels, hints, groups and required
// flags come from the resource; validation comes from the entity's own schema, so the form rejects
// exactly what the action would reject. A refused submit re-renders this with the posted values and the
// issues against the fields they name — there is no client state to lose.

import type { JSX } from '@solidjs/web';
import type { UltimateError } from '@ultimat3/core';
import { t, useI18n } from '@ultimat3/i18n';
import { Button, Card, Checkbox, ErrorState, Field, Link } from '@ultimat3/ui';
import styles from './admin.module.scss';
import { type ControlText, clearFieldOf } from './control-text';
import { type AdminErrorParts, adminErrorFrom } from './errors';
import type { AdminField } from './fields';
import { clearableSecrets, DRAWN_FIELD } from './form-decode';
import type { AdminRow } from './registry';
import type { AdminResource } from './resource';
import { fieldsFor } from './resource-layout';
import { VERSION_FIELD } from './row-version';
import type { ValidationIssue } from './validate';
import type { WidgetContext } from './widget-value';
import { Widget } from './widgets';

export interface AdminFormProps<Row extends AdminRow> {
  readonly resource: AdminResource<Row>;
  readonly mode: 'create' | 'edit';
  /** The stored row, or a new row's defaults. What a refused post typed is `typed`. */
  readonly values: Readonly<Record<string, unknown>>;
  readonly issues: readonly ValidationIssue[];
  readonly error: AdminErrorParts | null;
  /** What the write itself refused with, in its words: above the fields, which keep what was typed. */
  readonly refusal?: UltimateError | undefined;
  readonly ctx: WidgetContext;
  /** Where the form posts: the URL that rendered it. */
  readonly action: string;
  /** Where Cancel goes — the list for a create, the row for an edit. */
  readonly cancelHref: string;
  /**
   * An edit's `rowVersion()` of the row it was rendered from, posted back as `_version` so the
   * write is refused if the row moved on meanwhile. `null` for a create, which has no row.
   */
  readonly version: string | null;
  /**
   * An edit's `drawnPrints()` of the same row, posted back as `_drawn`: what tells a control nobody
   * touched from one changed back, once the row has moved on.
   */
  readonly drawn?: string | null;
  /** What a refused post typed, by field: drawn in the place of `values`, exactly as it was. */
  readonly typed?: ReadonlyMap<string, ControlText>;
  /** The sealed columns a refused edit had ticked to clear. Empty on a first render, always. */
  readonly clear?: readonly string[];
}

/** The column an issue is about: `price` for `price.minor`, whose one box is the price's. */
const columnOf = (issue: ValidationIssue): string => issue.path.split('.')[0] ?? '';

const issuesFor = (issues: readonly ValidationIssue[], field: string): readonly ValidationIssue[] =>
  issues.filter((issue) => columnOf(issue) === field);

/**
 * The line under a control: the declared `hintKey`, and — for a sealed column on an edit — that an
 * empty box keeps the stored value. Both, when both apply.
 */
const hintOf = (field: AdminField, unchanged: boolean): string | undefined => {
  const lines = [
    ...(field.hintKey === undefined ? [] : [t(field.hintKey)]),
    ...(unchanged ? [t('admin.form.secret-unchanged')] : []),
  ];
  return lines.length === 0 ? undefined : lines.join(' ');
};

/**
 * An issue the admin raised itself carries a key; the schema's own carry their message, which is also
 * what is said where the app has no words for the key: the reason in English, never the key's name.
 */
export const issueText = (issue: ValidationIssue): string =>
  issue.messageKey === undefined || !useI18n().has(issue.messageKey)
    ? issue.message
    : t(issue.messageKey, issue.messageValues);

export function AdminForm<Row extends AdminRow>(props: AdminFormProps<Row>): JSX.Element {
  if (props.error !== null) {
    return <ErrorState error={adminErrorFrom(props.error)} />;
  }

  const titleKey = props.mode === 'create' ? 'admin.form.create' : 'admin.form.edit';

  const clearable = props.mode === 'edit' ? clearableSecrets(props.resource) : [];

  // A field that exists on the other side only (`on`) is not drawn, and a group left with nothing
  // to draw is not drawn either.
  const groups = props.resource.formGroups
    .map((group) => ({ titleKey: group.titleKey, fields: fieldsFor(group.fields, props.mode) }))
    .filter((group) => group.fields.length > 0);
  const drawn = groups.flatMap((group) => group.fields);

  /** One line of the summary, linked to the box it is about where this form draws one. */
  const problem = (issue: ValidationIssue): JSX.Element => {
    const field = drawn.find((one) => one.name === columnOf(issue));
    // The row changed under the form, or a refusal of the whole row: no column to name.
    if (issue.path === '' || issue.path === VERSION_FIELD) return <li>{issueText(issue)}</li>;
    // Refused over a column this form does not draw: named, with no box to jump to.
    if (field === undefined) {
      return (
        <li>
          {issue.path}: {issueText(issue)}
        </li>
      );
    }
    return (
      <li>
        <a href={`#x-admin-field-${field.name}`}>{t(field.labelKey)}</a>: {issueText(issue)}
      </li>
    );
  };

  const input = (field: AdminField): JSX.Element => {
    const secret = field.type === 'secret';
    const value = props.values[field.name];
    const own = issuesFor(props.issues, field.name);
    return (
      // The anchor target the issue summary links to. <Field> owns the control's own
      // id, so the deep link lands on the wrapper and the label still points at the input.
      <div id={`x-admin-field-${field.name}`}>
        <Field
          label={t(field.labelKey)}
          // A sealed column is required to CREATE a row and optional ever after: an empty box on
          // an edit means "leave it as it is", because nothing can prefill it. A column holding the
          // empty string takes one: `required` there would refuse every save of the row.
          required={
            secret ? field.required && props.mode === 'create' : field.required && value !== ''
          }
          hint={hintOf(field, secret && props.mode === 'edit')}
          error={own.length === 0 ? undefined : own.map(issueText).join(' ')}
        >
          {(control) => (
            <Widget
              field={field}
              // A sealed column's widget takes no value by TYPE (`widget-value.ts`), so what a
              // refused post typed into it is dropped there, once, for every caller.
              value={value}
              typed={secret ? undefined : props.typed?.get(field.name)}
              ctx={props.ctx}
              mode="edit"
              control={control}
            />
          )}
        </Field>
        {clearable.includes(field) ? (
          // The only way to say "no value" of a secret nothing draws. Unticked unless the operator
          // ticked it, and it names its column: two of these on one form would read the same.
          <Checkbox
            name={clearFieldOf(field.name)}
            label={t('admin.form.secret-clear')}
            description={t(field.labelKey)}
            checked={props.clear?.includes(field.name) === true}
          />
        ) : null}
      </div>
    );
  };

  return (
    <Card header={<h2>{t(titleKey, { entity: t(props.resource.titleKey) })}</h2>}>
      <form class={styles['form']} method="post" action={props.action}>
        {props.version === null ? null : (
          <input type="hidden" name={VERSION_FIELD} value={props.version} />
        )}
        {props.drawn === null || props.drawn === undefined ? null : (
          <input type="hidden" name={DRAWN_FIELD} value={props.drawn} />
        )}
        {props.issues.length === 0 ? null : (
          <div class="x-admin-issues" role="alert" tabindex={-1}>
            <h3>{t('admin.form.issues')}</h3>
            <ul>{props.issues.map(problem)}</ul>
          </div>
        )}
        {props.refusal === undefined ? null : <ErrorState error={props.refusal} />}

        {groups.map((group) =>
          group.titleKey === null ? (
            group.fields.map(input)
          ) : (
            <fieldset class={styles['section']}>
              <legend>{t(group.titleKey)}</legend>
              {group.fields.map(input)}
            </fieldset>
          ),
        )}

        <div class={styles['actions']}>
          <Button type="submit">{t('admin.form.save')}</Button>
          <Link appearance="button" variant="ghost" tone="neutral" href={props.cancelHref}>
            {t('admin.form.cancel')}
          </Link>
        </div>
      </form>
    </Card>
  );
}
