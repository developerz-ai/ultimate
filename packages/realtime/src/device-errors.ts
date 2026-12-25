// Every refusal a `deviceSocket()` makes. The three device codes are its own; an upgrade refusal
// reuses the sync node's socket codes (the condition is the same one), with a fix that names the
// device declaration instead of `syncNode`, because that is the file the reader has to edit.

import { renderFixShellArg } from '@ultimat3/core';
import { RealtimeError } from './realtime-error';

/** The longest `deadlineMs` a request may wait — here, so the timeout's `fix:` never prints past it. */
export const DEVICE_MAX_DEADLINE_MS = 600_000;

/** The device's id rendered for a pasteable call: verbatim when shell-safe, a placeholder otherwise. */
const idArg = (deviceId: string): string => renderFixShellArg(deviceId, '<deviceId>');

/**
 * The device could not be reached, for this tenant, on any node: either nothing was handed over (no
 * socket, a contested socket, too many unanswered requests, or a dropped frame) or the frame was
 * handed over and no answer will come (the socket closed or this process stopped). `delivered` says
 * which, so a caller can decide whether retrying a write is safe without reading `cause`. The
 * refusal is answered at once, never by waiting out the deadline, and is identical for a device of
 * another tenant, so a request cannot learn that a device id exists somewhere it may not reach.
 */
export class DeviceOfflineError extends RealtimeError {
  /** `false`: nothing ran, retry is safe. `true`, also when nobody knows: the device may have run it. */
  readonly delivered: boolean;
  /**
   * The same for a reader of the serialized error (`--json`, a stored job failure). Set here and not
   * through `RealtimeError`: every island loads that class, and no browser builds this error.
   */
  override readonly meta: Readonly<Record<string, unknown>>;

  constructor(args: { path: string; deviceId: string; reason: string; delivered?: boolean }) {
    const device = JSON.stringify(args.deviceId);
    const delivered = args.delivered ?? true;
    super({
      code: 'X_DEVICE_OFFLINE',
      cause: delivered
        ? `deviceSocket("${args.path}") gets no answer from device ${device}, which may have run the request: ${args.reason}`
        : `deviceSocket("${args.path}") holds no open socket for device ${device} under the caller's tenant: ${args.reason}`,
      fix: delivered
        ? `x doctor --json   # then, once the device redials, ask it whether the request ran before deviceLink.request(ctx, '${idArg(args.deviceId)}', frame) sends a write again`
        : `x doctor --json   # then retry deviceLink.request(ctx, '${idArg(args.deviceId)}', frame) once the device redials; across replicas every role needs NATS_URL set (or one transport in apps/<app>/runtime.ts)`,
    });
    this.delivered = delivered;
    this.meta = { delivered };
  }
}

/**
 * The device took the request frame and sent no `response` carrying its id before the deadline —
 * or, for a `disconnect()`, the node registered as holding it never said it closed the socket.
 */
export class DeviceRequestTimeoutError extends RealtimeError {
  constructor(args: {
    path: string;
    deviceId: string;
    deadlineMs: number;
    operation?: 'request' | 'disconnect' | undefined;
  }) {
    const id = idArg(args.deviceId);
    super({
      code: 'X_DEVICE_REQUEST_TIMEOUT',
      cause:
        args.operation === 'disconnect'
          ? `the node holding device ${JSON.stringify(args.deviceId)} on deviceSocket("${args.path}") did not confirm the disconnect within ${args.deadlineMs}ms`
          : `device ${JSON.stringify(args.deviceId)} on deviceSocket("${args.path}") did not answer within ${args.deadlineMs}ms`,
      fix:
        args.operation === 'disconnect'
          ? `x doctor --json   # then retry deviceLink.disconnect(ctx, '${id}', reason); a node that died holding it closes on its own within three beats`
          : `deviceLink.request(ctx, '${id}', frame, { deadlineMs: ${Math.min(args.deadlineMs * 2, DEVICE_MAX_DEADLINE_MS)} })   # or answer every request with { type: 'response', id, frame } on the device`,
    });
  }
}

/** A frame past `DEVICE_FRAME_MAX_BYTES`, in either direction. */
export class DeviceFrameTooLargeError extends RealtimeError {
  constructor(args: { path: string; bytes: number; limit: number }) {
    super({
      code: 'X_DEVICE_FRAME_TOO_LARGE',
      cause: `a frame of ${args.bytes} bytes on deviceSocket("${args.path}") is past the framework's ${args.limit}-byte frame limit`,
      fix: `import { DEVICE_FRAME_MAX_BYTES } from '@ultimat3/realtime/server'   # then split the payload under it, or store the bytes and send their key`,
    });
  }
}

/** No bearer token, or one the resolver refused or that has expired: 401 before any socket exists. */
export function deviceUnauthenticated(path: string, reason: string): RealtimeError {
  return new RealtimeError({
    code: 'X_SOCKET_UNAUTHENTICATED',
    cause: `the device upgrade on ${path} was refused: ${reason}`,
    fix: `curl -i -H 'Authorization: Bearer <token>' -H 'Upgrade: websocket' "$APP_URL${renderFixShellArg(path, '/link')}"   # a token deviceSocket({ resolveToken }) resolves to a grant whose expiresAt is in the future`,
  });
}

/** The actor already holds `limit` device sockets on this node. */
export function deviceSocketLimit(path: string, limit: number): RealtimeError {
  return new RealtimeError({
    code: 'X_SOCKET_LIMIT',
    cause: `this actor already holds ${limit} sockets on deviceSocket("${path}") on this node — its maxSocketsPerActor`,
    fix: `deviceSocket({ path: '${path}', maxSocketsPerActor: ${limit * 2}, … })   # or close the actor's other device connections`,
  });
}

/**
 * The upgrade carried an `Origin`, so a BROWSER is dialling — and a device socket is for clients
 * that are not one. Only an origin the declaration lists exactly is admitted.
 */
export function deviceOriginRefused(path: string, admitted: readonly string[]): RealtimeError {
  const list = admitted.length === 0 ? 'no browser origin at all' : `only ${admitted.join(', ')}`;
  return new RealtimeError({
    code: 'X_SOCKET_ORIGIN_REFUSED',
    cause: `the device upgrade on ${path} carried an Origin header, and this device socket admits ${list}`,
    fix: `deviceSocket({ path: '${path}', allowedOrigins: ['https://www.example.com'], … })   # only when a browser page really is a device; a non-browser client sends no Origin`,
  });
}

/** The resolver raised, or did not decide within the upgrade's deadline: come back, not "signed out". */
export function deviceAuthUnavailable(detail: string): RealtimeError {
  return new RealtimeError({
    code: 'X_SOCKET_AUTH_UNAVAILABLE',
    cause: `deviceSocket({ resolveToken }) did not decide who a connecting device is: ${detail}`,
    fix: 'x doctor --json',
  });
}

/** The node's `hello` named a wire version newer than this agent speaks, or none at all. */
export class DeviceWireVersionError extends RealtimeError {
  /** `node: null` — the hello carried no `v`: a node older than the versioned wire updates. */
  constructor(args: { spoken: number; node: number | null }) {
    super(
      args.node === null
        ? {
            code: 'X_DEVICE_WIRE_VERSION',
            cause: `the node's hello carries no device wire version (\`v\`), and this agent reads only a versioned hello (up to v${args.spoken}), so it cannot tell which frames the node speaks`,
            fix: 'bun update @ultimat3/realtime   # on the node side, then redeploy it: every node since 31.52.0 sends v in its hello',
          }
        : {
            code: 'X_DEVICE_WIRE_VERSION',
            cause: `the node's hello carries device wire v${args.node}, and this agent speaks up to v${args.spoken}, so it cannot read the node's frames`,
            fix: 'bun update @ultimat3/realtime   # on the agent side, then restart it — or pin the node to the version the device firmware speaks',
          },
    );
  }
}
