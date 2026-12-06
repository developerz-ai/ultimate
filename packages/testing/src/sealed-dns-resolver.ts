// The `Resolver` half of the sealed resolver: an instance asks its own c-ares channel, never
// `Bun.dns`, so each class is sealed on its prototype (a named import shares it). A sealed instance
// consumes one gate verdict without going through a second module-level resolver.

// why: `node:dns`'s two `Resolver` classes are what an app's own resolver instance is built from.
import nodeDns from 'node:dns';
import type { DnsGate } from './sealed-dns';

/** Each `Resolver` method and the query its arguments ask; `resolve` names its record type. */
const RESOLVER_QUERIES: Readonly<Record<string, (args: readonly unknown[]) => string>> = {
  resolve: (args) => (typeof args[1] === 'string' ? args[1].toUpperCase() : 'A'),
  resolve4: () => 'A',
  resolve6: () => 'AAAA',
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
};

type Method = (this: unknown, ...args: unknown[]) => unknown;

/** Inherited methods must become inherited again on uninstall, not remain own overrides. */
const sealPrototype = (prototype: object, promised: boolean, gate: DnsGate): (() => void) => {
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const [name, queryOf] of Object.entries(RESOLVER_QUERIES)) {
    const original = Reflect.get(prototype, name) as Method;
    originals.set(name, Object.getOwnPropertyDescriptor(prototype, name));
    // A `function`, not an arrow: the real method needs the instance its own servers live on.
    Reflect.set(prototype, name, function sealed(this: unknown, ...args: unknown[]): unknown {
      const query = queryOf(args);
      const verdict = gate(String(args[0]), query);
      if ('real' in verdict) return Reflect.apply(original, this, args);
      const options = args[1];
      const ttl =
        typeof options === 'object' && options !== null && Reflect.get(options, 'ttl') === true;
      const answer =
        'answer' in verdict
          ? verdict.answer.map((address) => {
              if (query === 'ANY') {
                return { type: address.includes(':') ? 'AAAA' : 'A', address, ttl: 0 };
              }
              return ttl ? { address, ttl: 0 } : address;
            })
          : undefined;
      if (promised) {
        return 'refused' in verdict ? Promise.reject(verdict.refused) : Promise.resolve(answer);
      }
      const callback = args.at(-1) as Method;
      return queueMicrotask(() => {
        if ('refused' in verdict) callback(verdict.refused);
        else callback(null, answer);
      });
    });
  }
  return () => {
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(prototype, name, descriptor);
      else Reflect.deleteProperty(prototype, name);
    }
  };
};

/** Seal both `Resolver` classes — callback and promise — and return the one uninstaller. */
export function installResolverSeal(gate: DnsGate): () => void {
  const restoreCallback = sealPrototype(nodeDns.Resolver.prototype, false, gate);
  const restorePromise = sealPrototype(nodeDns.promises.Resolver.prototype, true, gate);
  return () => {
    restorePromise();
    restoreCallback();
  };
}
