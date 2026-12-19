// Side effect: every resolver wrapped ONCE, at load, as a pass-through behind one gate — `node:dns`
// (both APIs), each async `Bun.dns` resolver and `Bun.dns.prefetch`. Sealing flips the gate, never
// a binding, so one captured before the seal is sealed too.

// The preload imports this second, after `quiet-logs`: Bun 1.5 snapshots `node:dns`'s ESM exports
// at the first import, and a snapshot taken before this ran is refused (`refuseLateDnsImport`).

import { UltimateError } from '@ultimat3/core';
import type { DnsGate } from './sealed-dns';
import { nodeDnsModule, patchNodeDns } from './sealed-dns-module';

/** The one gate, process-wide: a second copy of this module reaches the wrappers the first made. */
interface GateSlot {
  gate: DnsGate | null;
}
const SLOT_KEY = Symbol.for('@ultimat3/testing.dnsGate');
const slot: GateSlot = (Reflect.get(globalThis, SLOT_KEY) as GateSlot | undefined) ?? {
  gate: null,
};
Reflect.set(globalThis, SLOT_KEY, slot);
const gateOf = (): DnsGate | null => slot.gate;

/** Seal every resolver behind `gate`; the uninstaller clears it, and each wrapper passes through. */
export function setDnsGate(gate: DnsGate): () => void {
  slot.gate = gate;
  return () => {
    if (slot.gate === gate) slot.gate = null;
  };
}

const familyOf = (address: string): number => (address.includes(':') ? 6 : 4);

/** The raw shape `Bun.dns` answers per query; `node:dns` maps it as it maps a real one. */
const shaped = (query: string, addresses: readonly string[]): unknown[] =>
  addresses.map((address) => {
    if (query === 'LOOKUP') return { address, family: familyOf(address), ttl: 0 };
    if (query === 'ANY') return { address, ttl: 0, type: familyOf(address) === 6 ? 'AAAA' : 'A' };
    return { address, ttl: 0 };
  });

/** Each async `Bun.dns` resolver and the query its arguments ask. */
const BUN_QUERIES: Readonly<Record<string, (args: readonly unknown[]) => string>> = {
  lookup: () => 'LOOKUP',
  resolve: (args) => (typeof args[1] === 'string' ? args[1].toUpperCase() : 'A'),
  resolveAny: () => 'ANY',
  resolveCaa: () => 'CAA',
  resolveCname: () => 'CNAME',
  resolveMx: () => 'MX',
  resolveNaptr: () => 'NAPTR',
  resolveNs: () => 'NS',
  resolvePtr: () => 'PTR',
  resolveSoa: () => 'SOA',
  resolveSrv: () => 'SRV',
  resolveTxt: () => 'TXT',
  reverse: () => 'REVERSE',
  lookupService: () => 'REVERSE',
};

type Resolve = (...args: unknown[]) => Promise<unknown>;
const WRAPPED = Symbol.for('@ultimat3/testing.dnsWrapped');

/** Assigned through `Reflect.set`: each is a writable data property the types declare a function. */
function patchBunDns(): void {
  if (Reflect.has(Reflect.get(Bun.dns, 'lookup') as object, WRAPPED)) return;
  for (const [name, queryOf] of Object.entries(BUN_QUERIES)) {
    const original = Reflect.get(Bun.dns, name) as Resolve;
    const sealed: Resolve = async (...args) => {
      const query = queryOf(args);
      const verdict = gateOf()?.(String(args[0]), query) ?? { real: true };
      if ('refused' in verdict) throw verdict.refused;
      if ('answer' in verdict) return shaped(query, verdict.answer);
      return Reflect.apply(original, Bun.dns, args);
    };
    Reflect.set(sealed, WRAPPED, true);
    Reflect.set(Bun.dns, name, sealed);
  }
  // `prefetch` is synchronous and answers nothing: a mocked name has nothing to warm, and an
  // unmocked one throws here rather than hide the egress until the dial that follows it.
  const originalPrefetch = Reflect.get(Bun.dns, 'prefetch') as (...args: unknown[]) => void;
  Reflect.set(Bun.dns, 'prefetch', (...args: unknown[]): void => {
    const verdict = gateOf()?.(String(args[0]), 'LOOKUP') ?? { real: true };
    if ('refused' in verdict) throw verdict.refused;
    if ('real' in verdict) Reflect.apply(originalPrefetch, Bun.dns, args);
  });
}

patchNodeDns(gateOf);
patchBunDns();

/**
 * Refuse a process whose `node:dns` ESM exports were snapshotted before the patch above: every
 * named import of it, in any module, then holds the real resolver. Asked by the preload before it
 * seals; loading this module never throws, so a tool that merely imports the package still runs.
 */
export async function refuseLateDnsImport(): Promise<void> {
  const { callback, promise } = nodeDnsModule();
  const [callbackNs, promiseNs] = await Promise.all([
    // why: the ESM namespaces ARE what is checked; `Bun.dns` has no named-import snapshot to read.
    import('node:dns'),
    // why: the promise twin is its own specifier, with its own namespace snapshot.
    import('node:dns/promises'),
  ]);
  if (callbackNs.lookup === callback['lookup'] && promiseNs.lookup === promise['lookup']) return;
  throw new UltimateError({
    code: 'X_TEST_DNS_SEAL_LATE',
    cause:
      'a module imported node:dns before @ultimat3/testing/preload, so its bindings reach the real resolver and a sealed test resolves real hosts',
    // First in the LIST, never only a first line: Bun links a file's builtins before any line runs.
    fix: 'grep -n preload bunfig.toml   # then list the testing preload first: preload = ["@ultimat3/testing/preload", "./scripts/test-setup.ts"], or on the command line make it the first flag: bun test --preload @ultimat3/testing/preload --preload ./scripts/test-setup.ts — a first-line import in your own preload is not enough, its other imports link node:dns before it runs',
  });
}
