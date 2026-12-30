// The members of a public interface, and the type aliases and functions, whose type was changed so that
// it only ACCEPTS more: an app hands the value in, and every value it handed in before still compiles.
// A digest cannot say one type contains another, so each row is a claim somebody reviewed, for one exact
// new type (`code`, its digest in the lock): changed again, it is judged again.

import type { ApiSymbol } from './public-api-compat-rules';
import { own } from './public-api-compat-rules';

export interface Widened {
  /** The member's code in `scripts/lib/public-api.lock.json`, or the symbol's `hash`, as reviewed. */
  readonly code: string;
  readonly why: string;
}

/**
 * `<specifier>#<interface>.<member>`, or `<specifier>#<symbol>` for an alias or a function → the type
 * reviewed, and why nothing that compiled stops. The rows of 33.5 were put to `tsc`: the published
 * 33.4.1 types handed to this tree's, in the direction an app uses each.
 */
export const WIDENED: Readonly<Record<string, Widened>> = Object.freeze({
  '@ultimat3/ai#AgentAction.continue': {
    code: 'ce8a8914',
    why: "why: every AgentAction is agent()'s; the app calls continue(), which takes `toolResults` beside the `user` it took, and every call that compiled still does",
  },
  '@ultimat3/auth#ApiKeyActorOptions.grantsOf': {
    code: '?6dc55cfd',
    why: "why: the app writes the function and the framework calls it: it is handed the key's org as a second argument, and a function that takes only the owner still assigns",
  },
  '@ultimat3/entity#ColumnExpr.atLeast': {
    code: 'bad16acd',
    why: "why: every ColumnExpr is expr.ts's own, handed to a check; the app calls atLeast(), which takes another column beside the number or bigint it took, as eq() always did",
  },
  '@ultimat3/entity#ReadBuilder.andWhere': {
    code: '72a89317',
    why: "why: the two overloads of 33.3 stand word for word, last, so a column type read off andWhere() is what it was (type-pins-money-path.ts); one more, first, takes 'price.currency' and 'price.minor', which ran already and did not compile",
  },
  '@ultimat3/entity#MeasureFn': {
    code: '68e29b35993087f4',
    why: "why: the app writes the measure; 'countDistinct' is one more word beside every one it took",
  },
  '@ultimat3/entity#MeasureValueOf': {
    code: '6ef2af7409833fd8',
    why: "why: what each measure of 33.4 answers is the same type; it names 'countDistinct' too",
  },
  '@ultimat3/entity#PredicateNode': {
    code: '6980bfa0a5ba9061',
    why: 'why: the app writes the tree andWhereNode() takes; `none` is one more kind of node beside every one it took',
  },
  '@ultimat3/realtime/server#GrantBook': {
    code: 'ddc2eaccfaa3242f',
    why: 'why: its constructor took nothing and takes one optional clock, so `new GrantBook()` still compiles',
  },
  '@ultimat3/realtime/server#NatsKvSetOptions.client': {
    code: '8f2862dd',
    why: 'why: the app writes the function and the framework calls it: it is handed the TTL, and a function that takes nothing still assigns',
  },
  '@ultimat3/scraping#ScrapeTarget.download': {
    code: 'f0d81f20',
    why: 'why: a third-party driver writes it and the framework calls it: its options carry an optional `signal` more, and one that reads `timeoutMs` alone still assigns',
  },
  '@ultimat3/scraping#pageOverTarget': {
    code: 'c957565e2e571e80',
    why: 'why: a function became a constant of the same parameters and the same answer; no caller can tell',
  },
  '@ultimat3/scraping/cdp#FoundChromeOptions': {
    code: '1613d94df29dbf06',
    why: 'why: an options object the app passes in; `onlyHosts` is one more optional member',
  },
  '@ultimat3/ui#DateTimeProps.timeStyle': {
    code: '?8427a317',
    why: "why: a prop the app passes in: 'none' is one more value beside every one it took",
  },
});

/** `recorded` with each reviewed member as `current` has it, so that only the rest is judged; or `current`, reviewed whole. */
export function withWidened(
  specifier: string,
  name: string,
  recorded: ApiSymbol,
  current: ApiSymbol,
  rows: Readonly<Record<string, Widened>> = WIDENED,
): ApiSymbol {
  if (own(rows, `${specifier}#${name}`)?.code === current.hash) return current;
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
