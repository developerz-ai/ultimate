// An input schema's change (`diffActions`, `diffQueries`, `diffJobs`): `breaking` where a payload
// the old schema accepted may be refused now, or mean something else, at the member it is about.

import type { ManifestChange } from './diff-change';
import { diffSchema } from './diff-schema';

type Changes = readonly ManifestChange[];

/** An action's or a query's: JSON, and the text of a URL or a form as well. */
export const diffInput = (path: string, before: unknown, after: unknown): Changes =>
  diffSchema(path, before, after, 'input');

/** A job's: JSON alone, and its sender may be long gone while the payload waits in the queue. */
export const diffPayload = (path: string, before: unknown, after: unknown): Changes =>
  diffSchema(path, before, after, 'payload').map((change) =>
    change.kind === 'breaking'
      ? { ...change, detail: `${change.detail}; a queued payload was written before` }
      : change,
  );
