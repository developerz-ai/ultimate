// An app with gated pages and no `auth.signInPath`: `x doctor` says so, beside a verdict it never
// moves. Postly had seven such pages, and a visitor refused one was sent to the marketing page.

import { afterEach, describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory or recursive-remove API, and no path joiner.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearRoutes } from '@ultimat3/render';
import { probe } from './cmd-doctor-fixture';
import { planNewApp } from './cmd-new';
import { signInFindings, signInProbe, usesDevViewer } from './doctor-sign-in';
import { doctorWarnings } from './doctor-warnings';

describe('unit · doctor · a wall with no door', () => {
  test('gated pages and no sign-in path: one finding, the pages counted, the fix a line to paste', () => {
    const [finding, ...rest] = signInFindings({
      signInPath: null,
      gated: ['/feed', '/runs', '/a'],
    });
    expect(rest).toEqual([]);
    expect(finding?.code).toBe('X_CONFIG_INVALID');
    expect(finding?.cause).toStartWith('/feed and 2 more need a signed-in visitor');
    expect(finding?.fix).toStartWith("auth: { signInPath: '/sign-in' }");
    expect(signInFindings({ signInPath: null, gated: ['/feed'] })[0]?.cause).toStartWith(
      '/feed needs a signed-in visitor',
    );
  });

  test.each([
    ['the path is declared', { signInPath: '/signin', gated: ['/feed'] }],
    ['nothing is gated', { signInPath: null, gated: [] }],
    ['the app did not load', { signInPath: null, gated: undefined }],
  ])('%s: nothing to say', (_name, fact) => {
    expect(signInFindings(fact)).toEqual([]);
  });

  test('asked beside the verdict, and a probe that cannot answer is silent', async () => {
    const codes = async (fact: Parameters<typeof signInFindings>[0] | undefined) => {
      const asked = probe({
        root: '/app',
        ...(fact === undefined ? {} : { signIn: async () => fact }),
      });
      return (await doctorWarnings(asked)).filter((one) => one.cause.includes('signInPath')).length;
    };
    expect(await codes({ signInPath: null, gated: ['/feed'] })).toBe(1);
    expect(await codes(undefined)).toBe(0);
  });
});

const resolved = (specifier: string): string => JSON.stringify(import.meta.resolve(specifier));
const page = (
  guard: string,
): string => `import { defineRoute } from ${resolved('@ultimat3/render')};
export const config = defineRoute({
  render: 'ssr', offline: 'runtime', meta: () => ({ title: 'T', description: 'x' }),${guard}
});
export const Page = () => null;
`;

const dirs: string[] = [];
afterEach(async () => {
  clearRoutes();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

// The rule above is handed its facts; this is where they come from, off an app on disk.
describe('unit · doctor · the facts, read off an app', () => {
  test('its gated page is counted and its public one is not', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'doctor-sign-in-'));
    dirs.push(dir);
    await Bun.write(
      join(dir, 'apps/web/app/feed/page.tsx'),
      page(" policy: { permission: 'feed:read' },"),
    );
    await Bun.write(join(dir, 'apps/web/app/about/page.tsx'), page(''));
    expect(await signInProbe(dir)).toEqual({ signInPath: null, gated: ['/feed'] });
  });

  // What `x new` wrote warned on its own first `x doctor`, over a page the app does not have yet.
  const VIEWER = "import { viewer } from './dev-actor';\nexport const authenticate = viewer;\n";
  test.each([
    ['on the development viewer there is no page to name', VIEWER, undefined, undefined],
    ['nor to one whose page is no sign-in', VIEWER, 'plugin', undefined],
    ['a door of its own beside the viewer', VIEWER, 'login', ['/feed']],
    ['a sign-in of its own', '// import { viewer } from "./dev-actor";\n', undefined, ['/feed']],
  ])('%s', async (_name, authenticator, door, gated) => {
    const dir = await mkdtemp(join(tmpdir(), 'doctor-sign-in-'));
    dirs.push(dir);
    const app = (file: string, text: string) => Bun.write(join(dir, 'apps/web/app', file), text);
    await app('feed/page.tsx', page(" policy: { permission: 'feed:read' },"));
    if (door !== undefined) await app(`${door}/page.tsx`, page(''));
    await app('auth/dev-actor.ts', 'export const viewer = () => null;\n');
    await app('auth/authenticator.ts', authenticator);
    expect(await signInProbe(dir)).toEqual({ signInPath: null, gated });
  });

  test('what `x new` writes is on the viewer, as the check reads it', () => {
    const path = 'apps/web/app/auth/authenticator.ts';
    const files = planNewApp({ name: 'sign-in-demo', example: true });
    const text = files.find((file) => file.path.endsWith(path))?.contents;
    expect(usesDevViewer(String(text))).toBe(true);
  });
});
