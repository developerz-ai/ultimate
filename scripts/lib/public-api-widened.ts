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
  '@ultimat3/entity#ReadBuilder.andWhereNode': {
    code: 'b20364a6',
    why: 'why: the app calls it with a tree; it takes a `PredicateTree`, which is every `PredicateNode` and one with a `none` in it. `PredicateNode` itself is what it was',
  },
  '@ultimat3/entity#ReadAggregates.aggregate': {
    code: '76e0fc61',
    why: "why: the app calls it with measures; it takes a `MeasureInput`, which is every `ChainMeasure` and 'countDistinct', and answers each of 33.4 with the type it did. `MeasureFn` itself is what it was",
  },
  '@ultimat3/realtime/server#GrantBook': {
    code: 'ddc2eaccfaa3242f',
    why: 'why: its constructor took nothing and takes one optional clock, so `new GrantBook()` still compiles',
  },
  '@ultimat3/scraping#ScrapeTarget.download': {
    code: 'f0d81f20',
    why: 'why: a third-party driver writes it and the framework calls it: its options carry an optional `signal` more, and one that reads `timeoutMs` alone still assigns',
  },
  '@ultimat3/scraping#pageOverTarget': {
    code: '52ca432c80cb0110',
    why: 'why: a function became a constant of the same parameters, and what it answers has every member of the `ScrapePage` it answered; no caller can tell',
  },
  '@ultimat3/scraping#fakePage': {
    code: '5b4c77611516bfe2',
    why: 'why: what it answers is the `ScrapePage` it answered, with every optional member there; a caller that names the type still compiles',
  },
  '@ultimat3/scraping#ScrapeRunArgs.page': {
    code: '132a76c7',
    why: 'why: the framework builds it and the app reads it: `page` is still a `ScrapePage`, with the four members that are optional there said to be there. Only code that builds one with a page of its own type has to say so',
  },
  '@ultimat3/scraping#AuthContext.page': {
    code: '132a76c7',
    why: 'why: the framework builds it and the app reads it: `page` is still a `ScrapePage`, with the four members that are optional there said to be there. Only code that builds one with a page of its own type has to say so',
  },
  '@ultimat3/scraping#RecoveryAttempt.page': {
    code: '132a76c7',
    why: 'why: the framework builds it and the app reads it: `page` is still a `ScrapePage`, with the four members that are optional there said to be there. Only code that builds one with a page of its own type has to say so',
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
