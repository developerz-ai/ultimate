// The `node:dns` half of the sealed resolver: every module function, callback and promise API,
// sealed on the module object itself, named imports included — Bun 1.4.6's `node:dns` no longer
// resolves through `Bun.dns` (#1164), so sealing that root stopped being enough.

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

/** The gate the installed seal reads; `null` when none is: a captured binding then runs for real. */
let installedGate: DnsGate | null = null;

function sealedCallback(name: string, original: Fn, queryOf: (args: readonly unknown[]) => string) {
  return function sealed(this: unknown, ...args: unknown[]): unknown {
    const verdict = installedGate?.(String(args[0]), queryOf(args)) ?? { real: true };
    if ('real' in verdict) return Reflect.apply(original, this, args);
    const callback = args.findLast((arg) => typeof arg === 'function') as NodeCallback | undefined;
    // Node answers on a later turn, never inside the call: so does the seal.
    queueMicrotask(() => {
      if ('refused' in verdict) callback?.(verdict.refused);
      else callback?.(null, ...answerOf(name, args, verdict.answer));
    });
    return undefined;
  };
}

function sealedPromise(name: string, original: Fn, queryOf: (args: readonly unknown[]) => string) {
  return async function sealed(this: unknown, ...args: unknown[]): Promise<unknown> {
    const verdict = installedGate?.(String(args[0]), queryOf(args)) ?? { real: true };
    if ('real' in verdict) return await Reflect.apply(original, this, args);
    if ('refused' in verdict) throw verdict.refused;
    const [first, family] = answerOf(name, args, verdict.answer);
    return name === 'lookup' && optionOf(args, 'all') !== true ? { address: first, family } : first;
  };
}

/** `node:dns` and its `promises`, as one object each: the ones every import spelling reads. */
// why: `require`, not `import`: an `import` here would build the namespace named imports bind to
// before the patch below, and those bindings would keep the real functions.
const nodeDns = require('node:dns') as Record<string, unknown> & {
  promises: Record<string, unknown>;
};

function sealApi(api: Record<string, unknown>, wrap: typeof sealedCallback): void {
  for (const [name, queryOf] of Object.entries(MODULE_QUERIES)) {
    const original = api[name];
    if (typeof original === 'function') api[name] = wrap(name, original as Fn, queryOf);
  }
}

let patched = false;

/**
 * Point the module's functions at `gate`, patching them on the first install. The patch stays:
 * a binding an app module captured cannot be restored, so uninstalling clears the gate instead,
 * and every sealed function then calls the real one.
 */
export function installModuleSeal(gate: DnsGate): () => void {
  if (!patched) {
    sealApi(nodeDns, sealedCallback);
    sealApi(nodeDns.promises, sealedPromise);
    patched = true;
  }
  installedGate = gate;
  return () => {
    if (installedGate === gate) installedGate = null;
  };
}

/** The module objects, for the `Resolver` seal: its classes, and the functions it answers through. */
export const nodeDnsModule = (): {
  readonly callback: Record<string, unknown>;
  readonly promise: Record<string, unknown>;
} => ({ callback: nodeDns, promise: nodeDns.promises });
