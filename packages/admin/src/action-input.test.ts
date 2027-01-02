// What a posted form becomes, and what of it is drawn again. The screens that do both are driven in
// `screen-refusal.test.ts`; here are the values themselves.

import { describe, expect, test } from 'bun:test';
import { type SchemaNode, t } from '@ultimat3/schema';
import { actionInputFields, decodeActionInput, postedActionInput } from './action-input';

const action = { name: 'note.send', input: t.object({ labels: t.record(t.string) }) };
/** An instant as a text, which a schema of an app's own may publish: `t.date` is a kind by itself. */
const instants: SchemaNode = {
  kind: 'object',
  properties: {
    at: { kind: 'string', format: 'date-time' },
    opens: { kind: 'string', format: 'date-time', sensitive: true },
  },
};
const labels = (raw: string): string | undefined =>
  postedActionInput(action, { 'input.labels': raw })['labels'];

describe('unit · an action input', () => {
  test('a minute typed for an instant is in UTC, in a password box too', () => {
    const open = { name: 'note.open', input: Object.assign(t.object({}), { node: instants }) };
    const fields = actionInputFields(open);
    expect(fields.map((field) => field.control)).toEqual(['datetime', 'secret']);
    const minute = '2027-01-01T12:30';
    expect(decodeActionInput(open, { 'input.at': minute, 'input.opens': minute })).toEqual({
      at: `${minute}:00.000Z`,
      opens: `${minute}:00.000Z`,
    });
  });

  test('JSON is drawn again as it was read: what the action was handed, and nothing beside it', () => {
    expect(labels('{"team": "blue"}')).toBe('{"team":"blue"}');
    expect(labels('{\n"team": "blue"}')).toBe('{\n  "team": "blue"\n}');
    expect(labels('{"team":"red","team":"blue"}')).toBe('{"team":"blue"}');
    expect(labels('{"a":{"password":"typed"},"a":1}')).toBe('{"a":1}');
    expect(labels('{"a":{"password":"typed"}}')).toBeUndefined();
    expect(labels('{"a":')).toBeUndefined();
  });
});
