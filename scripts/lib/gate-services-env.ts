// Busy-box setup inputs: which test-service ports are held, the free shift, and the two generated
// files the gate validates. Fixture inputs are read from strings so port choice and URL rewriting are
// testable without docker, a compose project, or a socket.

// why: Bun ships no path joiner; these paths reach Bun.file and the shell as one already-joined word.
import { join } from 'node:path';
import { DEFAULT_PORT_OFFSET, shiftedEnv, shiftedPortsOverride } from '../remote-verify';

export const GATE_SERVICES_ENV = 'docker/gate-services.env';
export const GATE_SERVICES_OVERRIDE = 'docker/.local-gate.override.yml';
export const COMPOSE_FILE = 'docker/docker-compose.test.yml';
export const TEST_SERVICES_ENV = 'docker/test-services.env';
/** Starting offset on a busy box: 5432 + 20000 stays inside 65535, as does every fixed port here. */
const FIRST_OFFSET = DEFAULT_PORT_OFFSET;

/** Published host ports, from the flow-style `ports:` lists in the test compose file. */
export function publishedPorts(compose: string): readonly number[] {
  return [
    ...new Set(
      [...compose.matchAll(/^\s{4}ports:\s*\[(.*)\]\s*$/gm)]
        .flatMap((line) => [
          ...(line[1] ?? '').matchAll(/'(?:(?:\d{1,3}\.){3}\d{1,3}:)?(\d+):\d+'/g),
        ])
        .map((binding) => Number.parseInt(binding[1] ?? '', 10))
        .filter((port) => Number.isInteger(port) && port > 0 && port <= 65_535),
    ),
  ].sort((a, b) => a - b);
}

/** TCP listeners on loopback, read from /proc/net/tcp rather than by binding a port. */
export async function loopbackListeners(): Promise<ReadonlySet<number>> {
  const ports = new Set<number>();
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    const handle = Bun.file(file);
    if (!(await handle.exists())) continue;
    for (const line of (await handle.text()).split('\n').slice(1)) {
      // State 0A is LISTEN; the local address's port is the hex field after the colon.
      if (!/^\s*\d+:\s*[0-9A-F]{8}:([0-9A-F]{4})\s+[0-9A-F]{8}:[0-9A-F]{4}\s+0A\b/.test(line)) {
        continue;
      }
      const hex = /^\s*\d+:\s*[0-9A-F]{8}:([0-9A-F]{4})\s/.exec(line)?.[1];
      if (hex !== undefined) ports.add(Number.parseInt(hex, 16));
    }
  }
  return ports;
}

/**
 * The first offset whose whole published set is free, or 0 when the fixed ports are free. An idle
 * box gets offset 0 so setup writes nothing and the shipped hint stays byte-for-byte unchanged.
 */
export function freePortOffset(
  ports: readonly number[],
  occupied: ReadonlySet<number>,
): number | undefined {
  if (ports.length === 0) return undefined;
  const ceiling = 65_535 - Math.max(0, ...ports);
  if (ports.every((port) => !occupied.has(port))) return 0;
  for (let offset = FIRST_OFFSET; offset <= ceiling; offset += 1) {
    if (ports.every((port) => !occupied.has(port + offset))) return offset;
  }
  return undefined;
}

export interface GateServicesFiles {
  readonly offset: number;
  readonly env: string;
  readonly override: string;
}

/** The generated pair: shifted TEST_* URLs and a compose `!override` replacing each port binding. */
export function gateServicesFiles(compose: string, env: string, offset: number): GateServicesFiles {
  return {
    offset,
    env: shiftedEnv(env, offset),
    override: shiftedPortsOverride(compose, offset),
  };
}

/** Write the pair only when the fixed ports are occupied, then report which files setup wrote. */
export async function prepareGateServices(
  root: string,
  occupied: ReadonlySet<number>,
): Promise<{ readonly files: GateServicesFiles | undefined; readonly wrote: boolean }> {
  const compose = await Bun.file(join(root, COMPOSE_FILE)).text();
  const ports = publishedPorts(compose);
  const offset = freePortOffset(ports, occupied);
  if (offset === undefined) return { files: undefined, wrote: false };
  if (offset === 0) return { files: undefined, wrote: false };
  const files = gateServicesFiles(
    compose,
    await Bun.file(join(root, TEST_SERVICES_ENV)).text(),
    offset,
  );
  await Promise.all([
    Bun.write(join(root, GATE_SERVICES_ENV), files.env),
    Bun.write(join(root, GATE_SERVICES_OVERRIDE), files.override),
  ]);
  return { files, wrote: true };
}

/** The two commands printed after a busy-box setup, with this checkout's own compose project name. */
export const gateServicesCommands = (project: string): readonly string[] => [
  `  docker compose -p ${project} -f ${COMPOSE_FILE} -f ${GATE_SERVICES_OVERRIDE} up -d --wait`,
  '  bun run verify',
];

/** The two generated files' text, both empty on an idle box that never ran a busy-box setup. */
export async function readGateServices(
  root: string,
): Promise<{ readonly env: string; readonly override: string }> {
  const envFile = Bun.file(join(root, GATE_SERVICES_ENV));
  const overrideFile = Bun.file(join(root, GATE_SERVICES_OVERRIDE));
  if (!(await envFile.exists()) && !(await overrideFile.exists())) return { env: '', override: '' };
  return {
    env: (await envFile.exists()) ? await envFile.text() : '',
    override: (await overrideFile.exists()) ? await overrideFile.text() : '',
  };
}
