#!/usr/bin/env bun
// One source for the gate's test-service port shift: setup writes the per-box env and compose
// override only when the committed ports are held, verify refuses when those files are missing or
// their ports are taken, and remote verification shifts the same bindings and URLs by one offset.

// why: Bun has no path joiner; the root is spelt with the host separator for Windows.
import { join } from 'node:path';
import { renderFixShellArg } from '../../packages/core/src/error-render';
import type { Finding } from './log';
import { TEST_SERVICES_ENV } from './test-services-hint';

/** The compose file whose published ports the gate shifts. */
export const TEST_COMPOSE_FILE = 'docker/docker-compose.test.yml';
/** The override setup writes beside it: gitignored, regenerated in place, never committed. */
export const GATE_OVERRIDE_FILE = 'docker/.local-gate.override.yml';
/** The env file setup writes from `TEST_SERVICES_ENV`: the shifted URLs the suites read. */
export const GATE_ENV_FILE = 'docker/gate-services.env';
/** The same fixed band remote verification uses: 5432 -> 15432, 6379 -> 16379. */
export const DEFAULT_PORT_OFFSET = 20_000;
/** Above 65535 the host side of a binding is not a port; no offset may wrap it. */
const MAX_PORT = 65_535;

/** `127.0.0.1:5432:5432` -> `127.0.0.1:15432:5432`: only the host side moves. */
const shiftBinding = (binding: string, offset: number): string =>
  binding.replace(
    /^((?:\d{1,3}\.){3}\d{1,3}:)?(\d+)(:\d+)$/,
    (_all, ip: string | undefined, host: string, rest: string) =>
      `${ip ?? ''}${String(Number(host) + offset)}${rest}`,
  );

/**
 * A compose override that REPLACES (`!override`, compose >= 2.24) each service's published ports
 * with the shifted ones. The test compose file writes every `ports:` as one flow list.
 */
export function shiftedPortsOverride(compose: string, offset: number): string {
  const out: string[] = ['services:'];
  let service: string | undefined;
  for (const line of compose.split('\n')) {
    const named = /^ {2}([a-z0-9-]+):\s*$/.exec(line);
    if (named !== null) service = named[1];
    const ports = /^ {4}ports:\s*\[(.*)\]\s*$/.exec(line);
    if (ports === null || service === undefined) continue;
    const bindings = [...(ports[1] ?? '').matchAll(/'([^']+)'/g)].map(
      (m) => `'${shiftBinding(m[1] ?? '', offset)}'`,
    );
    out.push(`  ${service}:`, `    ports: !override [${bindings.join(', ')}]`);
  }
  return `${out.join('\n')}\n`;
}

/** The services' URLs with each `127.0.0.1:<port>` / `127.0.0.2:<port>` moved by the same offset. */
export const shiftedEnv = (env: string, offset: number): string =>
  env.replace(
    /(127\.0\.0\.[12]):(\d+)/g,
    (_all, ip: string, port: string) => `${ip}:${String(Number(port) + offset)}`,
  );

/** The highest host port the compose file publishes: an offset may not push it past 65535. */
export const highestPublishedPort = (compose: string): number =>
  Math.max(
    0,
    ...[...compose.matchAll(/'(?:(?:\d{1,3}\.){3}\d{1,3}:)?(\d+):\d+'/g)].map((m) => Number(m[1])),
  );

/** Host ports the gate uses, read from the compose file and the env, never restated. */
export function publishedHostPorts(compose: string, env: string): readonly number[] {
  const fromCompose = [...compose.matchAll(/'(?:(?:\d{1,3}\.){3}\d{1,3}:)?(\d+):\d+'/g)].map((m) =>
    Number(m[1]),
  );
  const fromEnv = [...env.matchAll(/127\.0\.0\.[12]:(\d+)/g)].map((m) => Number(m[1]));
  return [...new Set([...fromCompose, ...fromEnv])].sort((a, b) => a - b);
}

/** Every host port one URL names, for a shifted-env refusal that names the actual collision. */
export function urlPorts(env: string): readonly number[] {
  return [...new Set([...env.matchAll(/127\.0\.0\.[12]:(\d+)/g)].map((m) => Number(m[1])))].sort(
    (a, b) => a - b,
  );
}

/**
 * A TCP connect with a short deadline: none of these servers needs a handshake to answer, and a
 * refused connection is the only thing a port probe may decide. Injected by callers and tests.
 */
export type PortProbe = (port: number) => Promise<boolean>;

/** A connect that resolves on open, refuses, or timeout, never waiting for application data. */
export const tcpPortReachable = async (port: number): Promise<boolean> => {
  let opened = false;
  try {
    const socket = await Bun.connect({
      hostname: '127.0.0.1',
      port,
      socket: {
        open(connection) {
          opened = true;
          connection.end();
        },
      },
    });
    socket.end();
    return opened;
  } catch {
    return false;
  }
};

/** The offset setup chooses for this box, or `undefined` when the default ports are all free. */
export async function requiredOffset(input: {
  readonly ports: readonly number[];
  readonly highestPort: number;
  readonly probe?: PortProbe;
}): Promise<number | undefined> {
  const probe = input.probe ?? tcpPortReachable;
  const busy = await Promise.all(
    input.ports.map(async (port) => ((await probe(port)) ? port : undefined)),
  );
  if (busy.every((port) => port === undefined)) return undefined;
  const ceiling = MAX_PORT - input.highestPort;
  for (let offset = DEFAULT_PORT_OFFSET; offset <= ceiling; offset += 1) {
    const occupied = await Promise.all(
      input.ports.map(async (port) => ((await probe(port + offset)) ? port + offset : undefined)),
    );
    if (occupied.every((port) => port === undefined)) return offset;
  }
  return ceiling + 1;
}

/** Nothing left to shift to: a distinct code from a missing override, with its own fix. */
export const exhausted: Finding = {
  code: 'X_GATE_SERVICES_UNAVAILABLE',
  cause: `every offset from ${DEFAULT_PORT_OFFSET} to the 65535 ceiling has an occupied gate port`,
  fix: 'bun run x -- clean --services   # stop other Compose stacks, then bun run setup and bun run verify',
};

/** What `prepareGateServices` decided, so setup and verify print only what happened. */
export type GateServicesDecision =
  | { readonly kind: 'default' }
  | { readonly kind: 'wrote'; readonly offset: number }
  | { readonly kind: 'refused'; readonly finding: Finding };

/** Wording for a refusal that names the missing file or the port actually held. */
function refusal(input: { readonly file?: string; readonly port?: number }): Finding {
  const cause =
    input.file !== undefined
      ? `${input.file} is missing, so the gate would start the unshifted services on ports another run holds`
      : `port ${String(input.port)} is already occupied by the shifted gate stack; refusing to take it over`;
  return {
    code: 'X_GATE_SERVICES_UNAVAILABLE',
    cause,
    fix: `rm -f ${renderFixShellArg(GATE_ENV_FILE, '<gate env file>')} ${renderFixShellArg(GATE_OVERRIDE_FILE, '<gate override file>')} && bun run setup   # regenerate this box's shifted gate services`,
  };
}

/**
 * The shared-box contract. On an idle box it touches no file and prints no line. On a shared box
 * setup writes both ignored files (only when the originals are free to overwrite), and verify
 * checks they exist and that every shifted port is free before any gate service is started.
 */
export async function prepareGateServices(input: {
  readonly root: string;
  readonly write: boolean;
  readonly probe?: PortProbe;
}): Promise<GateServicesDecision> {
  const compose = await Bun.file(join(input.root, TEST_COMPOSE_FILE)).text();
  const original = await Bun.file(join(input.root, TEST_SERVICES_ENV)).text();
  const ports = publishedHostPorts(compose, original);
  const offset = await requiredOffset({
    ports,
    highestPort: highestPublishedPort(compose),
    ...(input.probe === undefined ? {} : { probe: input.probe }),
  });
  if (offset === undefined) return { kind: 'default' };
  if (offset > MAX_PORT - highestPublishedPort(compose))
    return { kind: 'refused', finding: exhausted };
  const probe = input.probe ?? tcpPortReachable;
  const override = join(input.root, GATE_OVERRIDE_FILE);
  const env = join(input.root, GATE_ENV_FILE);
  if (!input.write) {
    if (!(await Bun.file(override).exists()) || !(await Bun.file(env).exists()))
      return { kind: 'refused', finding: refusal({ file: GATE_OVERRIDE_FILE }) };
    const busy = await Promise.all(
      urlPorts(await Bun.file(env).text()).map(async (port) =>
        (await probe(port)) ? port : undefined,
      ),
    );
    const port = busy.find((value) => value !== undefined);
    if (port !== undefined) return { kind: 'refused', finding: refusal({ port }) };
    return { kind: 'wrote', offset };
  }
  // Nothing is deleted: a setup that fails halfway leaves the old files, and verify re-refuses.
  await Bun.write(override, shiftedPortsOverride(compose, offset));
  await Bun.write(env, shiftedEnv(original, offset));
  return { kind: 'wrote', offset };
}
