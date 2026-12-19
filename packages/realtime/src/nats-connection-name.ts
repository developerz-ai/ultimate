// Single responsibility: the name a NATS connection carries, which is what the server prints in
// `nats server report connections` and in every "Slow Consumer" line. One constant `ultimate` made
// 21 connections of one app indistinguishable from each other and from every other app's.

// why: Bun has no hostname API of its own; `node:os` is the one reader of the kernel's name.
import { hostname } from 'node:os';
import { serviceResource } from '@ultimat3/core';

export interface ConnectionIdentity {
  /** The installed service name (`serviceResource()`); `unknown_service` before the boot names it. */
  readonly app: string;
  /** `ROLE`; unset is `web`, as `resolveRole` reads it. */
  readonly role: string | undefined;
  /** The pod or container: Kubernetes and Docker both make it the hostname. */
  readonly host: string;
  /** The process: two supervised `sync` children in one container share the other three. */
  readonly pid: number;
}

/** Anything outside a plain identifier becomes `-`, so the `/` separators stay unambiguous. */
const part = (value: string): string => value.replaceAll(/[^A-Za-z0-9_.:-]/g, '-') || '-';

/** `ultimate/<app>/<role>/<host>/<pid>`, read at each dial: the boot names the service after imports. */
export function natsConnectionName(identity: ConnectionIdentity = currentIdentity()): string {
  const role = identity.role === undefined || identity.role === '' ? 'web' : identity.role;
  return `ultimate/${part(identity.app)}/${part(role)}/${part(identity.host)}/${identity.pid}`;
}

function currentIdentity(): ConnectionIdentity {
  return {
    app: serviceResource().serviceName,
    role: process.env['ROLE'],
    host: hostname(),
    pid: process.pid,
  };
}
