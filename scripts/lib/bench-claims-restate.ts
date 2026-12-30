// A page with one claim's figure replaced, where its pattern reads it and nowhere else on the page.

import type { BenchClaim } from './bench-claims-table';

/** The claim's pattern over a page as it is wrapped: the checker matches with whitespace collapsed. */
const wrapped = (pattern: RegExp): RegExp =>
  new RegExp(pattern.source.replaceAll(' ', '\\s+'), `${pattern.flags.replace('d', '')}d`);

/** `text` as it is where the claim is not stated in it. */
export function restated(text: string, claim: BenchClaim, measured: string): string {
  const [from, to] = wrapped(claim.pattern).exec(text)?.indices?.[1] ?? [];
  return from === undefined || to === undefined
    ? text
    : text.slice(0, from) + measured + text.slice(to);
}
