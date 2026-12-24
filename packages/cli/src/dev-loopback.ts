// `x dev` listens on `localhost`, which is ONE of the machine's two loopback addresses. A program on
// the other, same port, does not collide with it: the boot is green, and `http://127.0.0.1:3000` is
// somebody else's page. Asked before the boot, while neither address can be this process's own.

import { stringField } from '@ultimat3/core';
import { ownerText, type PortOwner, portOwner } from './dev-lock-holder-dir';
import type { Finding } from './output';
import { freeDevPortPair } from './port-pair-free';
import { portFree } from './port-probe';
import { quoteArg } from './shell-quote';
import { DEV_BINDING } from './web-binding';

const LOOPBACKS = ['127.0.0.1', '[::1]'] as const;
export type Loopback = (typeof LOOPBACKS)[number];

/** Only a taken port counts: a machine without IPv6 refuses `::1` too, and nobody holds it there. */
const taken = (address: Loopback, port: number): boolean => {
  try {
    const hostname = address.replace(/^\[|\]$/g, '');
    Bun.listen({ hostname, port, socket: { data() {} } }).stop(true);
    return false;
  } catch (error) {
    return stringField(error, 'code') === 'EADDRINUSE';
  }
};

/** The loopback address another program has on `port`, when `x dev` is to listen on `localhost`. */
export const strangersLoopback = (port: number, hostname: string): Loopback | undefined =>
  hostname === DEV_BINDING.hostname && port !== 0
    ? LOOPBACKS.find((address) => taken(address, port))
    : undefined;

/** Said once the app is up, and never a refusal: `http://localhost:<port>` is this app all the same. */
export async function strangerFinding(
  address: Loopback,
  port: number,
  owner: (port: number) => Promise<PortOwner> = portOwner,
): Promise<Finding> {
  const at = `:${String(port)}`;
  const suggestion = await freeDevPortPair(port, portFree);
  return {
    code: 'X_PORT_IN_USE',
    cause: `http://${address}${at} is not this app: ${ownerText(await owner(port)) ?? 'another process'} listens there, and x dev has only the other address of localhost`,
    fix: `x dev --port ${quoteArg(String(suggestion))}   # or keep this one, and open http://localhost${at} alone`,
  };
}
