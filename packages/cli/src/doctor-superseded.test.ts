import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory primitive and no recursive delete.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { reportDoctor } from './cmd-doctor';
import { probe } from './cmd-doctor-fixture';
import { SUPERSEDED_WORKAROUND, supersededFindings } from './doctor-superseded';
import { SUPERSEDED_WORKAROUNDS } from './superseded';

/** One app holding every row's workaround, each where an app keeps it. */
const WORKAROUNDS: Readonly<Record<string, { readonly path: string; readonly text: string }>> = {
  'ssr-until-hole': {
    path: 'apps/web/app/dashboard/page.tsx',
    text: [
      "import { defineRoute } from '@ultimat3/render';",
      'export const config = defineRoute({',
      "  // 'ssr', not 'stream': the framework has no hole marker yet.",
      "  render: 'ssr',",
      '});',
    ].join('\n'),
  },
  'token-unimplemented': {
    path: 'apps/web/app/api-keys/mint-cli.ts',
    text: '// Mints a key by hand: `x token` is not implemented.\nexport const mint = 1;\n',
  },
  'verify-no-only': {
    path: 'docs/framework/gaps.md',
    text: '# Gaps\n\n- the gate has no `--only`, so CI runs every step\n',
  },
  'dev-no-tls': {
    path: 'bin/serve-https.ts',
    text: '// x dev cannot serve https on the LAN, so this terminates TLS.\nBun.serve({});\n',
  },
  'patched-ultimat3-dependency': {
    path: 'package.json',
    text: '{\n  "patchedDependencies": {\n    "@ultimat3/jobs@31.51.0": "patches/jobs.patch"\n  }\n}\n',
  },
  'bunfig-jsx-preload': {
    path: 'packages/ui/bunfig.toml',
    text: '[test]\n# an extra preload so .tsx compiles with the framework JSX\npreload = ["./jsx.ts"]\n',
  },
  'chrome-path-symlink': {
    path: '.github/workflows/ci.yml',
    text: '      # e2e wants google-chrome: symlink chromium\n      - run: sudo ln -sf /usr/bin/chromium /usr/bin/google-chrome\n',
  },
  'build-before-verify': {
    path: 'bin/check',
    text: '#!/bin/sh\n# build first, or budgets is unmeasured\nbunx x build --target static\nexec bunx x verify\n',
  },
  'stop-by-hand': {
    path: 'bin/stop',
    text: "#!/bin/sh\n# stops what bin/dev started\npkill -f 'x dev' || true\n",
  },
  'suite-sharding-wrapper': {
    path: 'scripts/gate-parts.ts',
    text: '// The gate in shards, one at a time: one x verify met the step deadline.\nexport const parts = 5;\n',
  },
  'advisory-lock-by-hand': {
    path: 'apps/web/api/payouts.ts',
    text: "await sql.unsafe('select pg_advisory_xact_lock(' + key + ')');\n",
  },
  'advisory-shared-lock-by-hand': {
    path: 'apps/web/api/exposures.ts',
    text: "await sql.unsafe('select pg_advisory_xact_lock_shared(' + key + ')');\n",
  },
  'retry-in-error-prose': {
    path: 'apps/web/shared/fetch-retry.ts',
    text: "export const again = (error: Error) => error.message.includes('try again');\n",
  },
  'oidc-by-hand': {
    path: 'apps/web/api/sso.ts',
    text: "export const discover = (issuer: string) => fetch(issuer + '/.well-known/openid-configuration');\n",
  },
  'limiter-on-lease-store': {
    path: 'apps/web/shared/fleet-limit.ts',
    text: '// Fleet-wide rate limit: one lease per slot.\nexport type Slots = LeaseStore;\n',
  },
};

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function app(files: Readonly<Record<string, string>>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'x-superseded-'));
  roots.push(root);
  await Bun.write(join(root, 'app.config.ts'), "export const config = { name: 'fixture-app' };\n");
  for (const [path, text] of Object.entries(files)) await Bun.write(join(root, path), text);
  return root;
}

describe('unit · x doctor superseded workarounds', () => {
  test('the fixture holds one workaround per table row: a new row needs its example', () => {
    expect(Object.keys(WORKAROUNDS).sort()).toEqual(
      SUPERSEDED_WORKAROUNDS.map((row) => row.id).sort(),
    );
  });

  test('each workaround is one warning, at its file, with the row fix', async () => {
    const root = await app(
      Object.fromEntries(Object.values(WORKAROUNDS).map(({ path, text }) => [path, text])),
    );
    const findings = await supersededFindings(root);
    const byAt = new Map(findings.map((finding) => [finding.at, finding]));
    expect(findings).toHaveLength(SUPERSEDED_WORKAROUNDS.length);
    for (const row of SUPERSEDED_WORKAROUNDS) {
      const at = WORKAROUNDS[row.id]?.path ?? '';
      const finding = byAt.get(at);
      expect(finding?.code).toBe(SUPERSEDED_WORKAROUND);
      expect(finding?.fix).toBe(row.fix);
      expect(finding?.cause).toContain(`'${row.id}'`);
      expect(finding?.cause).toContain(row.shippedIn);
    }
  });

  test('an app with none of them reports nothing', async () => {
    const root = await app({
      'apps/web/app/dashboard/page.tsx': "export const config = { render: 'ssr' };\n",
      'README.md': 'Run `x verify --only lint` and `x token create`.\n',
    });
    expect(await supersededFindings(root)).toEqual([]);
  });

  test('vendored copies are never read', async () => {
    const hit = WORKAROUNDS['verify-no-only'];
    const root = await app({ 'docs/node_modules/pkg/gaps.md': hit?.text ?? '' });
    expect(await supersededFindings(root)).toEqual([]);
  });

  // `bin/**/*` holds compiled helpers too: one with a NUL in its first bytes is a binary, skipped
  // on that prefix, never loaded whole and handed to every matcher. The wrapper text inside it
  // would otherwise be a hit, so a scan that read the file would say so here.
  test('a compiled binary under bin/ is never scanned; a script beside it still is', async () => {
    const wrapper = WORKAROUNDS['build-before-verify']?.text ?? '';
    const root = await app({
      'bin/server': `\u007fELF\u0002\u0001\u0001\u0000\u0000${'\u0000'.repeat(64)}\n${wrapper}`,
      'bin/check': wrapper,
    });
    expect((await supersededFindings(root)).map((finding) => finding.at)).toEqual(['bin/check']);
  });

  test('x doctor reports them beside the verdict, never in it', async () => {
    const token = WORKAROUNDS['token-unimplemented'];
    const root = await app({ [token?.path ?? '']: token?.text ?? '' });
    const result = await reportDoctor(probe({ root }));
    const findings = (result.findings ?? []).map((finding) => finding.code);
    expect(findings).not.toContain(SUPERSEDED_WORKAROUND);
    const data = result.data as { readonly warnings?: readonly { readonly code: string }[] };
    expect(data.warnings?.map((warning) => warning.code)).toContain(SUPERSEDED_WORKAROUND);
  });
});
