// The members of a public interface whose type was changed so that it only ACCEPTS more: an app hands
// the value in, and every value it handed in before still compiles. A digest cannot say one type
// contains another, so each row is a claim a human reviewed, for one exact new type (`code`, the
// member's digest in the lock): changed again, the member is judged again.

import type { ApiSymbol } from './public-api-compat-rules';
import { own } from './public-api-compat-rules';

export interface Widened {
  /** The member's code in `scripts/lib/public-api.lock.json`, as reviewed. */
  readonly code: string;
  readonly why: string;
}

/** `<specifier>#<interface>.<member>` → the type reviewed, and why nothing that compiled stops. */
export const WIDENED: Readonly<Record<string, Widened>> = Object.freeze({
  '@ultimat3/auth#ApiKeyActorOptions.grantsOf': {
    code: '?6dc55cfd',
    why: "why: the app writes the function and the framework calls it: it is handed the key's org as a second argument, and a function that takes only the owner still assigns",
  },
  '@ultimat3/entity#ColumnExpr.atLeast': {
    code: 'bad16acd',
    why: "why: every ColumnExpr is expr.ts's own, handed to a check; the app calls atLeast(), which takes another column beside the number or bigint it took, as eq() always did",
  },
  '@ultimat3/entity#ReadBuilder.andWhere': {
    code: '54ca5d69',
    why: "why: every ReadBuilder is entity's own, and the app calls andWhere(), which takes 'price.currency' and 'price.minor' beside every column it took: both ran already and did not compile",
  },
  '@ultimat3/seo#FeedChannel.feedUrl': {
    code: 'bdb0bbf9',
    why: 'why: the app supplies this input: a complete set of per-format addresses is accepted beside the shared address, every previous string still assigns, and the existing partial feedUrls override retains precedence',
  },
  '@ultimat3/ui#DateTimeProps.timeStyle': {
    code: '?8427a317',
    why: "why: a prop the app passes in: 'none' is one more value beside every one it took",
  },
});

/** `recorded` with each reviewed member as `current` has it, so that only the rest is judged. */
export function withWidened(
  specifier: string,
  name: string,
  recorded: ApiSymbol,
  current: ApiSymbol,
  rows: Readonly<Record<string, Widened>> = WIDENED,
): ApiSymbol {
  const was = recorded.shape;
  const now = current.shape;
  if (was?.kind !== 'members' || now?.kind !== 'members') return recorded;
  const reviewed = Object.keys(was.members).filter((member) => {
    const row = own(rows, `${specifier}#${name}.${member}`);
    return row !== undefined && row.code === own(now.members, member);
  });
  if (reviewed.length === 0) return recorded;
  const members = { ...was.members };
  for (const member of reviewed) members[member] = own(now.members, member) ?? '';
  return { ...recorded, shape: { ...was, members } };
}
