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
import { signInFindings, signInProbe } from './doctor-sign-in';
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
  test('on the development viewer there is no page to name; with a sign-in of its own there is', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'doctor-sign-in-'));
    dirs.push(dir);
    await Bun.write(
      join(dir, 'apps/web/app/feed/page.tsx'),
      page(" policy: { permission: 'feed:read' },"),
    );
    const path = 'apps/web/app/auth/authenticator.ts';
    const scaffolded = planNewApp({ name: 'sign-in-demo', example: true }).find((file) =>
      file.path.endsWith(path),
    )?.contents;
    await Bun.write(join(dir, path), String(scaffolded));
    expect(await signInProbe(dir)).toEqual({ signInPath: null, gated: undefined });

    await Bun.write(join(dir, path), "// import { devAuthenticate } from './dev-actor';\n");
    expect(await signInProbe(dir)).toEqual({ signInPath: null, gated: ['/feed'] });
  });
});
