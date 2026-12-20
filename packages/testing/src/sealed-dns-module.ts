// The `node:dns` half of the sealed resolver: every module function, callback and promise API,
// wrapped on the module object itself, named imports included — Bun 1.4.6's `node:dns` no longer
// resolves through `Bun.dns` (#1164), so sealing that root stopped being enough. Wrapped once, by
// `sealed-dns-patch.ts` at preload load; each wrapper asks the gate it is handed at CALL time.

import type { DnsGate } from './sealed-dns';

type NodeCallback = (error: unknown, ...answer: unknown[]) => void;
type Fn = (...args: unknown[]) => unknown;

/** Each `node:dns` resolution function and the query its arguments ask. */
const MODULE_QUERIES: Readonly<Record<string, (args: readonly unknown[]) => string>> = {
  lookup: () => 'LOOKUP',
  lookupService: () => 'REVERSE',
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

const familyOf = (address: string): number => (address.includes(':') ? 6 : 4);

const optionOf = (args: readonly unknown[], key: string): unknown => {
  const options = args[1];
  return typeof options === 'object' && options !== null ? Reflect.get(options, key) : undefined;
};

/**
 * What node's own function answers for an address list, as the arguments asked for it: `lookup`'s
 * one address and family or its `all` list, `{ ttl: true }`'s records, `resolveAny`'s typed ones.
 * Only the address queries reach here (`ADDRESS_QUERIES`); the gate refuses the rest.
 */
const answerOf = (name: string, args: readonly unknown[], addresses: readonly string[]) => {
  if (name === 'lookup') {
    const all = addresses.map((address) => ({ address, family: familyOf(address) }));
    return optionOf(args, 'all') === true ? [all] : [all[0]?.address, all[0]?.family];
  }
  if (name === 'resolveAny') {
    return [
      addresses.map((address) => ({
        type: familyOf(address) === 6 ? 'AAAA' : 'A',
        address,
        ttl: 0,
      })),
    ];
  }
  if (optionOf(args, 'ttl') === true) return [addresses.map((address) => ({ address, ttl: 0 }))];
  return [[...addresses]];
};

/** The installed gate, read per call; `null` (unsealed) makes every wrapper a pass-through. */
export type GateOf = () => DnsGate | null;

type Wrap = (name: string, original: Fn, queryOf: (args: readonly unknown[]) => string) => Fn;

const sealedCallback =
  (gateOf: GateOf): Wrap =>
  (name, original, queryOf) =>
    function sealed(this: unknown, ...args: unknown[]): unknown {
      const verdict = gateOf()?.(String(args[0]), queryOf(args)) ?? { real: true };
      if ('real' in verdict) return Reflect.apply(original, this, args);
      const callback = args.findLast((arg) => typeof arg === 'function') as
        | NodeCallback
        | undefined;
      // Node answers on a later turn, never inside the call: so does the seal.
      queueMicrotask(() => {
        if ('refused' in verdict) callback?.(verdict.refused);
        else callback?.(null, ...answerOf(name, args, verdict.answer));
      });
      return undefined;
    };

const sealedPromise =
  (gateOf: GateOf): Wrap =>
  (name, original, queryOf) =>
    async function sealed(this: unknown, ...args: unknown[]): Promise<unknown> {
      const verdict = gateOf()?.(String(args[0]), queryOf(args)) ?? { real: true };
      if ('real' in verdict) return await Reflect.apply(original, this, args);
      if ('refused' in verdict) throw verdict.refused;
      const [first, family] = answerOf(name, args, verdict.answer);
      return name === 'lookup' && optionOf(args, 'all') !== true
        ? { address: first, family }
        : first;
    };

/** `node:dns` and its `promises`, as one object each: the ones every import spelling reads. */
// why: `require`, not `import`: an `import` here would build the namespace named imports bind to
// before the patch, and those bindings would keep the real functions.
const nodeDns = require('node:dns') as Record<string, unknown> & {
  promises: Record<string, unknown>;
};

/** Marks a wrapper, so a second load of this module (a second copy of the package) never wraps it
 *  again: one layer, reading the one process-wide gate. */
const WRAPPED = Symbol.for('@ultimat3/testing.dnsWrapped');
const PROMISIFY_CUSTOM = Symbol.for('nodejs.util.promisify.custom');

function sealApi(api: Record<string, unknown>, wrap: Wrap): void {
  for (const [name, queryOf] of Object.entries(MODULE_QUERIES)) {
    const original = api[name];
    if (typeof original !== 'function' || Reflect.has(original, WRAPPED)) continue;
    const sealed = wrap(name, original as Fn, queryOf);
    // `util.promisify` reads these (`customPromisifyArgs` on Bun 1.5, `promisify.custom` on 1.4):
    // without them `promisify(lookup)` answers the address alone. `custom` is the REAL promise
    // function, so it points at the wrapped twin instead — or the seal would be bypassed.
    for (const key of Object.getOwnPropertySymbols(original)) {
      const twin = nodeDns.promises[name];
      const value =
        key === PROMISIFY_CUSTOM && twin !== undefined ? twin : Reflect.get(original, key);
      Reflect.set(sealed, key, value);
    }
    Reflect.set(sealed, WRAPPED, true);
    api[name] = sealed;
  }
}

/**
 * Wrap every module function, both APIs, once: `gateOf()` is read per call, so sealing never
 * swaps a binding and a binding captured at any time after this is sealed with the rest.
 * The promise API first: a callback function's `promisify.custom` points at its wrapped twin.
 */
export function patchNodeDns(gateOf: GateOf): void {
  sealApi(nodeDns.promises, sealedPromise(gateOf));
  sealApi(nodeDns, sealedCallback(gateOf));
}

/** The module objects, for the `Resolver` seal: its classes, and the functions it answers through. */
export const nodeDnsModule = (): {
  readonly callback: Record<string, unknown>;
  readonly promise: Record<string, unknown>;
} => ({ callback: nodeDns, promise: nodeDns.promises });
