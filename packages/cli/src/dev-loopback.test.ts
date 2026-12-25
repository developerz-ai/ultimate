// `localhost` is two addresses and `x dev` listens on one: a program on the other is seen before the
// boot, named, and never a refusal. A machine without the address has nobody there.

import { expect, test } from 'bun:test';
import { strangerFinding, strangersLoopback } from './dev-loopback';
import { DEV_BINDING } from './web-binding';

/** A listener on `hostname`, or none where this machine has no such address (no IPv6). */
const listenOn = (hostname: string) => {
  try {
    return Bun.listen({ hostname, port: 0, socket: { data() {} } });
  } catch {
    return undefined;
  }
};

// was: "a program on %s is seen, and only while it listens"
test.each([
  ['127.0.0.1', '127.0.0.1'],
  ['::1', '[::1]'],
] as const)('a program on %s is seen, and nobody on an empty port', (hostname, address) => {
  const stranger = listenOn(hostname);
  if (stranger === undefined) return expect(hostname).toBe('::1');
  const { port } = stranger;
  try {
    expect(strangersLoopback(port, DEV_BINDING.hostname)).toBe(address);
    // `--host 127.0.0.1` or `0.0.0.0`: the bind itself is what collides, and the preflight says so.
    expect(strangersLoopback(port, '0.0.0.0')).toBeUndefined();
  } finally {
    stranger.stop(true);
  }
  // Port 1, not the one just let go: that one is anybody's to take.
  expect(strangersLoopback(1, DEV_BINDING.hostname)).toBeUndefined();
});

test('port 0 is nobody’s yet', () => {
  expect(strangersLoopback(0, DEV_BINDING.hostname)).toBeUndefined();
});

test('the line names the holder, the address that is not the app, and the one that is', async () => {
  const owner = async () => ({ pid: 41, command: 'node', cwd: '/w/other' });
  const { code, cause, fix } = await strangerFinding('127.0.0.1', 3000, owner);
  expect(code).toBe('X_PORT_IN_USE');
  expect(cause).toStartWith('http://127.0.0.1:3000 is not this app: pid 41 (node) in /w/other');
  expect(fix).toMatch(
    /^x dev --port \d+ {3}# or keep this one, and open http:\/\/localhost:3000 alone$/,
  );
  expect((await strangerFinding('[::1]', 3000, async () => ({}))).cause).toContain(
    'another process',
  );
});
