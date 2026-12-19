// The resolver half of the sealed network: every `Bun.dns` resolution function and `node:dns`'s
// module functions, wrapped at load (`sealed-dns-patch.ts`; a binding captured before the seal
// included: `sealed-dns-late.test.ts`), and its `Resolver` instances (`sealed-dns-resolver.ts`).
// WHAT a name resolves to is `sealed-network.ts`'s one gate, handed in.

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
 * Point every resolver at `gate` and return the uninstaller. Nothing is swapped: the wrappers went
 * in at load (`sealed-dns-patch.ts`) and read the gate per call, so the uninstaller clears it and
 * a binding taken at any time follows. The `Resolver` prototypes are sealed here, per install: an
 * instance finds its methods on the prototype at call time, so their timing never mattered.
 */
export function installDnsSeal(gate: DnsGate): () => void {
  const clearGate = setDnsGate(gate);
  const restoreResolver = installResolverSeal(gate);
  return () => {
    restoreResolver();
    clearGate();
  };
}
