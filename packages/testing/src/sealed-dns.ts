// The resolver half of the sealed network: every `Bun.dns` resolution function and `node:dns`'s
// module functions, wrapped at load (`sealed-dns-patch.ts`), and its `Resolver` instances
// (`sealed-dns-resolver.ts`). WHAT a name resolves to is `sealed-network.ts`'s one gate, handed in.

// A binding captured before the seal is sealed too (`sealed-dns-late.test.ts`); a `Resolver` method
// is sealed when looked up on an instance after the seal, not when bound off it before.

import { setDnsGate } from './sealed-dns-patch';
import { installResolverSeal } from './sealed-dns-resolver';

/** One query's verdict: the addresses to answer, a refusal to raise, or `real` for the resolver. */
export type DnsVerdict =
  | { readonly answer: readonly string[] }
  | { readonly refused: Error }
  | { readonly real: true };

/** `LOOKUP` (getaddrinfo), `REVERSE` (an address to its names) or a record type: `A`, `MX`, … */
export type DnsGate = (name: string, query: string) => DnsVerdict;

/**
 * The queries an address list can answer. A mock declares an HTTP endpoint, not a zone: an MX or
 * TXT answer would be invented, so the gate answers only these and refuses the rest.
 */
export const ADDRESS_QUERIES: ReadonlySet<string> = new Set(['LOOKUP', 'A', 'ANY']);

/**
 * Point every resolver at `gate` and return the uninstaller. The module functions and `Bun.dns`
 * are not swapped: their wrappers went in at load (`sealed-dns-patch.ts`) and read the gate per
 * call, so a binding of THEM taken at any time follows it. The `Resolver` prototypes ARE swapped
 * here, per install: a method looked up on an instance after the seal is sealed, one bound off it
 * before (`resolver.resolve4.bind(resolver)`) keeps the real method.
 */
export function installDnsSeal(gate: DnsGate): () => void {
  const clearGate = setDnsGate(gate);
  const restoreResolver = installResolverSeal(gate);
  return () => {
    restoreResolver();
    clearGate();
  };
}
