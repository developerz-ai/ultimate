// Where a push started: the commit its branch pointed at before it. GitHub writes it into the event
// file of a push build. `HEAD^1` is that commit only for a push of one; a break in an earlier commit
// of a longer push is on both sides of it.

import { t } from '@ultimat3/schema';
import { parseJson } from './upgrade-registry';

type Env = Readonly<Record<string, string | undefined>>;

const EVENT = t.object({ before: t.string });
const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
/** What GitHub sends for a branch the push made. */
const NO_COMMIT = /^0+$/;

export interface PushStart {
  /** Absent: the push created the branch. */
  readonly commit?: string;
}

/** `undefined` wherever nothing says: no GitHub push build, or an event file that cannot be read. */
export async function pushStart(env: Env): Promise<PushStart | undefined> {
  const path = env['GITHUB_EVENT_PATH'];
  // Other events carry a `before` too, and it is not where a push started.
  if (env['GITHUB_EVENT_NAME'] !== 'push' || path === undefined || path === '') return undefined;
  const text = await Bun.file(path)
    .text()
    .catch(() => '');
  const parsed = EVENT.safeParse(parseJson(text));
  if (parsed.issues !== undefined) return undefined;
  const { before } = parsed.value as { readonly before: string };
  if (!COMMIT.test(before)) return undefined;
  return NO_COMMIT.test(before) ? {} : { commit: before };
}
