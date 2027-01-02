// An action's input schema, as the form it renders and the posted strings it reads back. The
// schema is the action's own (`t.object({ … })`); this file reads its introspectable node — the
// one IR OpenAPI, MCP and HTTP coercion read — and never writes a second description of it.

import { isRedactedKey } from '@ultimat3/core';
import {
  coerceNode,
  holdsSensitive,
  requiredKeys,
  type SchemaNode,
  tryIntrospect,
} from '@ultimat3/schema';
import { posted } from './control-text';
import type { AdminAction } from './registry';

/** A posted action input is `input.<property>`: the envelope's own names can never collide. */
export const ACTION_INPUT_PREFIX = 'input.';

/** The control one property of an action's input is drawn as. */
export type ActionInputControl =
  'text' | 'secret' | 'number' | 'checkbox' | 'select' | 'datetime' | 'json';

export interface ActionInputField {
  readonly name: string;
  /** `admin.input.<action>.<name>` — beside the action's own label key, never under it. */
  readonly labelKey: string;
  readonly control: ActionInputControl;
  /** Never written back into a page, whatever its control: `postedActionInput` leaves it out. */
  readonly secret: boolean;
  readonly required: boolean;
  /** The closed set of a `select`. */
  readonly values: readonly string[];
  readonly node: SchemaNode;
}

/** Whether the logs would redact anything under `node` by its name, at any depth. */
function namesSecret(node: SchemaNode, seen: Set<SchemaNode> = new Set()): boolean {
  if (seen.has(node)) return false;
  seen.add(node);
  const { properties = {}, items, valueNode, anyOf = [] } = node;
  return (
    Object.keys(properties).some(isRedactedKey) ||
    [...Object.values(properties), items, valueNode, ...anyOf].some(
      (under) => under !== undefined && namesSecret(under, seen),
    )
  );
}

/**
 * Typed in and never drawn again: an input declared `.sensitive()`, or one the logs redact by its
 * name, at any depth of it.
 */
const isSecretInput = (name: string, node: SchemaNode): boolean =>
  holdsSensitive(node) || isRedactedKey(name) || namesSecret(node);

/**
 * JSON that was typed, as it may be drawn again: written from what the parser read, which is what the
 * action was handed. Of a name typed twice the text holds both values and the parser only the last.
 * `undefined` where a name in it is one the logs redact, which the schema never said (`t.record`, an
 * unknown), and for text that is no JSON, of which nobody can tell.
 */
function redrawnJson(raw: string): string | undefined {
  let secret = false;
  let read: unknown;
  try {
    read = JSON.parse(raw, (key, value: unknown) => {
      secret ||= isRedactedKey(key);
      return value;
    });
  } catch {
    return undefined;
  }
  return secret ? undefined : JSON.stringify(read, null, raw.includes('\n') ? 2 : undefined);
}

const controlOf = (node: SchemaNode, secret: boolean): ActionInputControl => {
  switch (node.kind) {
    case 'string':
      if (secret) return 'secret';
      return isInstant(node) ? 'datetime' : 'text';
    case 'number':
      return 'number';
    case 'boolean':
      return 'checkbox';
    case 'enum':
      return 'select';
    case 'date':
      return 'datetime';
    default:
      // An object, a list, a union, money: typed as JSON and judged by the schema.
      return 'json';
  }
};

/**
 * The fields of an action's form, in the schema's own property order. Empty for an action with no
 * input schema and for a schema that is not an introspectable object — such an action's button is
 * a confirm, and its schema still judges whatever a caller sends.
 */
export function actionInputFields(
  action: Pick<AdminAction, 'name' | 'input'>,
): readonly ActionInputField[] {
  const node = tryIntrospect(action.input);
  if (node === undefined || node.kind !== 'object' || node.properties === undefined) return [];
  const required = requiredKeys(node);
  return Object.entries(node.properties).map(([name, property]) => {
    // `.sensitive()` on the input as a whole is on each of its fields.
    const secret = node.sensitive === true || isSecretInput(name, property);
    return {
      name,
      // Under `admin.input`, never under the action's own `admin.action.<name>`: a JSON catalog is
      // a tree, so the action's label (a leaf) could not also hold its fields (a branch).
      labelKey: `admin.input.${action.name}.${name}`,
      control: controlOf(property, secret),
      secret,
      required: required.includes(name),
      values: (property.values ?? []).map(String),
      node: property,
    };
  });
}

/** The input takes "nothing": it is optional, has a default, or its schema admits `null`. */
export const takesNone = (field: ActionInputField): boolean =>
  !field.required || field.node.nullable === true;

/**
 * A boolean that may also be nothing is a choice of three. A box has two answers, and an unticked
 * one said `false` for an input the operator never answered — over its own default included.
 */
export const isThreeStateInput = (field: ActionInputField): boolean =>
  field.control === 'checkbox' && takesNone(field);

const isInstant = (node: SchemaNode): boolean =>
  node.kind === 'date' || (node.kind === 'string' && node.format === 'date-time');

const LOCAL_MINUTE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

const jsonOf = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    // Left as typed: the schema names the field, which a thrown SyntaxError would not.
    return raw;
  }
};

/**
 * The posted form → the input the action's schema judges. Converts and never validates: a value
 * that will not convert is passed through as typed, so the schema refuses it in its own words
 * against the field that carried it. An empty box of an optional field is absent, never `''`; of a
 * required one that admits `null`, it is `null`.
 */
export function decodeActionInput(
  action: Pick<AdminAction, 'name' | 'input'>,
  form: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const field of actionInputFields(action)) {
    const raw = posted(form, `${ACTION_INPUT_PREFIX}${field.name}`);
    // An unchecked box posts nothing at all, so absence IS the answer for a checkbox.
    if (field.control === 'checkbox' && !isThreeStateInput(field)) {
      out[field.name] = raw !== undefined && raw !== 'false';
      continue;
    }
    if (raw === undefined || raw === '') {
      if (!field.required) continue;
      if (field.node.nullable === true) out[field.name] = null;
      else if (field.control === 'text' || field.control === 'secret') out[field.name] = '';
      continue;
    }
    if (field.control === 'checkbox') {
      out[field.name] = raw !== 'false';
      continue;
    }
    if (field.control === 'json') out[field.name] = jsonOf(raw);
    // `datetime-local` posts `YYYY-MM-DDTHH:mm`, and the control says UTC beside the box.
    // A secret one is a password box, and is typed the same way.
    else if (isInstant(field.node) && LOCAL_MINUTE.test(raw)) {
      out[field.name] = coerceNode(field.node, `${raw}:00.000Z`);
    } else out[field.name] = coerceNode(field.node, raw);
  }
  return out;
}

/** What a refused form shows again: what was typed, by field. Never a secret. */
export function postedActionInput(
  action: Pick<AdminAction, 'name' | 'input'>,
  form: Readonly<Record<string, unknown>>,
): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const field of actionInputFields(action)) {
    if (field.secret) continue;
    const raw = posted(form, `${ACTION_INPUT_PREFIX}${field.name}`);
    const shown = raw !== undefined && field.control === 'json' ? redrawnJson(raw) : raw;
    if (shown !== undefined) out[field.name] = shown;
  }
  return out;
}
