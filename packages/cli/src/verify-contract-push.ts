// Where a push to a branch started: the commit the branch pointed at before it. GitHub writes it into
// the event file of a push build. `HEAD^1` is that commit only for a push of one; a break in an
// earlier commit of a longer push is on both sides of it.

import { t } from '@ultimat3/schema';
import { parseJson } from './upgrade-registry';

type Env = Readonly<Record<string, string | undefined>>;

const EVENT = t.object({
  ref: t.string,
  before: t.string,
  repository: t.optional(t.object({ default_branch: t.optional(t.string) })),
});
const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
/** What GitHub sends for a branch the push made. */
const NO_COMMIT = /^0+$/;

export interface PushStart {
  /** Absent: the push created the branch. */
  readonly commit?: string;
  /** The event says that the branch is the default one, whatever the checkout has a name for. */
  readonly toDefault: boolean;
}

/**
 * `undefined` wherever nothing says: no GitHub build of a push to a branch, or an event file that
 * cannot be read. A pushed tag has a `before` as well: where the tag stood, a release ago or never.
 */
export async function pushStart(env: Env): Promise<PushStart | undefined> {
  const path = env['GITHUB_EVENT_PATH'];
  // Other events carry a `before` too, and it is not where a push started.
  if (env['GITHUB_EVENT_NAME'] !== 'push' || path === undefined || path === '') return undefined;
  const text = await Bun.file(path)
    .text()
    .catch(() => '');
  const parsed = EVENT.safeParse(parseJson(text));
  if (parsed.issues !== undefined) return undefined;
  const { ref, before, repository } = parsed.value as {
    readonly ref: string;
    readonly before: string;
    readonly repository?: { readonly default_branch?: string };
  };
  if (!ref.startsWith('refs/heads/') || !COMMIT.test(before)) return undefined;
  const toDefault = ref === `refs/heads/${repository?.default_branch ?? ''}`;
  return NO_COMMIT.test(before) ? { toDefault } : { commit: before, toDefault };
}
