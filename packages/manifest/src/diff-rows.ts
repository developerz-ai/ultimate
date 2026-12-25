// What a client decodes, an action's output and a query's row, by one rule: a member added is
// `additive`; one removed, retyped or no longer required is `breaking`, and so is a value that can
// be answered now and could not before. Never `canonicalJson` inequality: an entity gaining a
// column would flip every `rows: X.$schema` read and every output built from it.

import type { ManifestChange } from './diff-change';
import { diffSchema } from './diff-schema';

/** The changes between two outputs at `path`: `actions.<name>.output`, then one per member. */
export const diffOutput = (
  path: string,
  before: unknown,
  after: unknown,
): readonly ManifestChange[] => diffSchema(path, before, after, 'output');

/** The changes between two rows at `path`: `queries.<name>.rows`, then one per member. */
export const diffRows = diffOutput;
