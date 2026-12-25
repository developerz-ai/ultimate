// TEST-ONLY: schemas in short, and a verdict in short, for the `diff-schema*` tests. Never in
// `index.ts`.

import type { ChangeKind, ManifestChange } from './diff-change';
import { diffInput } from './diff-input';
import { diffOutput } from './diff-rows';

export const STRING = { type: 'string' };
export const NULL = { type: 'null' };
export const object = (properties: Record<string, unknown>, required: readonly string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
export const nullable = (schema: unknown) => ({ anyOf: [schema, NULL] });

export const told = (changes: readonly ManifestChange[]): readonly [ChangeKind, string, string][] =>
  changes.map((change) => [change.kind, change.path, change.detail]);
export const input = (before: unknown, after: unknown) => told(diffInput('input', before, after));
export const output = (before: unknown, after: unknown) =>
  told(diffOutput('output', before, after));
/** The verdict in each direction: a widening breaks a reader, a narrowing breaks a sender. */
export const kinds = (before: unknown, after: unknown): readonly [ChangeKind[], ChangeKind[]] => [
  diffInput('p', before, after).map((change) => change.kind),
  diffOutput('p', before, after).map((change) => change.kind),
];
