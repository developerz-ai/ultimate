// Babel 8.1.3+ swaps `Error.prepareStackTrace` only around formatting one error's stack and puts it
// back in a `finally`; before it, Babel installed its rewriter on the first transform and left it,
// which turned a later `TypeError`'s stack into `Error: …`. The island transform keeps no guard of
// its own, so this holds the property itself, proved in a child process on the Babel installed:
// overlapping transforms, one of them failing to parse, leave the hook as it was found.

import { expect, test } from 'bun:test';

const PROBE = `
const { transformIslandTsx } = await import(${JSON.stringify(`${import.meta.dir}/solid-loader.ts`)});
const found = Error.prepareStackTrace;
const [a, b, bad] = await Promise.allSettled([
  transformIslandTsx('export const A = () => <div>{1}</div>;', '/tmp/a.island.tsx'),
  transformIslandTsx('export const B = () => <p />;', '/tmp/b.island.tsx'),
  transformIslandTsx('export const C = () => <div', '/tmp/c.island.tsx'),
]);
// The failing parse's own stack is read first: that is where Babel formats an error's trace.
const valid = [a, b].map((result) => result?.status);
const parse = bad?.status === 'rejected' ? String(bad.reason?.stack ?? bad.reason).split('\\n')[0] : 'resolved';
const header = (new TypeError('selector moved').stack ?? '').split('\\n')[0];
console.log(JSON.stringify({ valid, parse, restored: Error.prepareStackTrace === found, header }));
`;

test('overlapping transforms, one of them failing, leave Error.prepareStackTrace as they found it', async () => {
  const child = Bun.spawn(['bun', '-e', PROBE], { stdout: 'pipe', stderr: 'pipe' });
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect({ exit: await child.exited, err: err.trim() }).toEqual({ exit: 0, err: '' });
  const result = JSON.parse(out.trim().split('\n').at(-1) ?? '{}') as {
    valid: string[];
    parse: string;
    restored: boolean;
    header: string;
  };
  // The malformed JSX must fail as a syntax error, or the probe never exercised Babel's error path.
  expect(result.parse).toContain('c.island.tsx');
  expect(result.parse).toContain('Unexpected token');
  expect(result).toEqual({
    valid: ['fulfilled', 'fulfilled'],
    parse: result.parse,
    restored: true,
    // What a leak cost an unrelated file in the same test process: a stack whose first line read
    // `Error: selector moved`, so `jobs`' operator trace lost the error's own class name.
    header: 'TypeError: selector moved',
  });
});
