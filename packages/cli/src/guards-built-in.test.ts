// Shipped guards run from the installed framework: an app with no copy still gets every one, its
// own guards run beside them, a copy it still holds wins with a warning, and `guards/shipped.json`
// is the one place an app changes how a shipped guard reports.

import { describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory API; `mkdtemp`/`rm` own a throwaway app root's lifetime.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.write takes one already joined.
import { join } from 'node:path';
import { guardReport } from './guards';
import {
  GUARD_VENDORED_CODE,
  parseShippedConfig,
  planBuiltIns,
  SHIPPED_GUARD_CONFIG,
} from './guards-built-in';
import { materializeGuard } from './guards-materialize';
import { SHIPPED_GUARD_NAMES, shippedGuardSource } from './templates/scaffold-guards';
import { VERIFY_FLOOR_FILE } from './verify-floor';

/** A server fetch with no signal: `raw-fetch` reports it, and nothing else shipped does. */
const FETCH = { 'apps/web/api/vendor.ts': "export const ping = () => fetch('https://a.test');\n" };

/** A `repo.ts` awaiting per loop turn: `repo-await-in-loop`, report-only by its own declaration. */
const LOOP = {
  'packages/db/src/posts/repo.ts':
    'export async function all(ids: string[]) {\n  for (const id of ids) {\n    await db.posts.find(id);\n  }\n}\n',
};

const OWN_GUARD = `export const guard = {
  summary: 'the app rule',
  check: () => [{ code: 'X_APP_RULE', cause: 'apps/web/app/a.ts breaks it', fix: 'x g action a' }],
};
`;

const withApp = async (
  files: Readonly<Record<string, string>>,
  body: (root: string) => Promise<void>,
): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), 'x-guards-built-in-'));
  try {
    // The one pin `runtime-pin` asks of every app, so only the case's own guard speaks.
    await Bun.write(join(root, 'package.json'), JSON.stringify({ engines: { bun: '1.4.4' } }));
    for (const [path, contents] of Object.entries(files)) {
      await Bun.write(join(root, path), contents);
    }
    await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const codes = (findings: readonly { readonly code: string }[]): readonly string[] =>
  findings.map((finding) => finding.code);

const config = (severity: Record<string, string> = {}): string => JSON.stringify({ severity });

describe('unit · shipped guards run from the installed framework', () => {
  test('an app holding only guards/shipped.json still gets every shipped guard, gating', async () => {
    await withApp({ [SHIPPED_GUARD_CONFIG]: config(), ...FETCH }, async (root) => {
      const report = await guardReport(root);
      expect(codes(report.findings)).toEqual(['X_RAW_FETCH']);
      expect(report.findings[0]?.at).toBe('apps/web/api/vendor.ts:1');
      expect(report.warnings).toEqual([]);
    });
  });

  test('an app with no guards/ at all gets every shipped guard too — report-only on main', async () => {
    await withApp({ ...FETCH }, async (root) => {
      const report = await guardReport(root);
      expect(report.findings).toEqual([]);
      expect(codes(report.warnings)).toEqual(['X_RAW_FETCH']);
    });
  });

  test("the app's own guard runs beside them", async () => {
    await withApp(
      { [SHIPPED_GUARD_CONFIG]: config(), 'guards/app-rule.ts': OWN_GUARD, ...FETCH },
      async (root) => {
        expect(codes((await guardReport(root)).findings)).toEqual(['X_APP_RULE', 'X_RAW_FETCH']);
      },
    );
  });

  test('a vendored copy wins, runs once, and a warning says it is built in now', async () => {
    const edited = (shippedGuardSource('raw-fetch') ?? '').replace(
      "const CODE = 'X_RAW_FETCH';",
      "const CODE = 'X_RAW_FETCH_LOCAL';",
    );
    expect(edited).toContain('X_RAW_FETCH_LOCAL');
    await withApp(
      { [SHIPPED_GUARD_CONFIG]: config(), 'guards/raw-fetch.ts': edited, ...FETCH },
      async (root) => {
        const report = await guardReport(root);
        expect(codes(report.findings)).toEqual(['X_RAW_FETCH_LOCAL']);
        expect(codes(report.warnings)).toEqual([GUARD_VENDORED_CODE]);
        expect(report.warnings[0]?.at).toBe('guards/raw-fetch.ts');
        expect(report.warnings[0]?.fix).toStartWith(
          'mv guards/raw-fetch.ts guards/app-raw-fetch.ts',
        );
      },
    );
  });
});

describe('unit · guards/shipped.json — one row per shipped guard', () => {
  test('"off" does not run it', async () => {
    await withApp(
      { [SHIPPED_GUARD_CONFIG]: config({ 'raw-fetch': 'off' }), ...FETCH },
      async (root) => {
        const report = await guardReport(root);
        expect([...report.findings, ...report.warnings]).toEqual([]);
      },
    );
  });

  test('"warning" lists it and never fails', async () => {
    await withApp(
      { [SHIPPED_GUARD_CONFIG]: config({ 'raw-fetch': 'warning' }), ...FETCH },
      async (root) => {
        const report = await guardReport(root);
        expect(report.findings).toEqual([]);
        expect(codes(report.warnings)).toEqual(['X_RAW_FETCH']);
      },
    );
  });

  test('"error" gates a guard that ships report-only; absent, it stays report-only', async () => {
    await withApp({ [SHIPPED_GUARD_CONFIG]: config(), ...LOOP }, async (root) => {
      const report = await guardReport(root);
      expect(report.findings).toEqual([]);
      expect(codes(report.warnings)).toEqual(['X_REPO_AWAIT_IN_LOOP']);
    });
    await withApp(
      { [SHIPPED_GUARD_CONFIG]: config({ 'repo-await-in-loop': 'error' }), ...LOOP },
      async (root) => {
        expect(codes((await guardReport(root)).findings)).toEqual(['X_REPO_AWAIT_IN_LOOP']);
      },
    );
  });

  // A finding a shipped guard newly sees ships as a warning, and an app that pinned the guard to
  // `"error"` was green before it: neither the default nor the pin fails the gate over it.
  test('a severity on ONE finding lists that one and gates its siblings, whatever the row says', async () => {
    const page = [
      'export const Page = (props: { open: boolean }) => (',
      '  <main>',
      '    <h1>Welcome back</h1>',
      "    <p>{props.open ? 'Close the panel' : null}</p>",
      '  </main>',
      ');',
      '',
    ].join('\n');
    for (const row of [{}, { 'untranslated-string': 'error' }]) {
      await withApp(
        { [SHIPPED_GUARD_CONFIG]: config(row), 'apps/web/site/page.tsx': page },
        async (root) => {
          const report = await guardReport(root);
          expect(report.findings.map((one) => one.at)).toEqual(['apps/web/site/page.tsx:3']);
          expect(report.warnings.map((one) => one.at)).toEqual(['apps/web/site/page.tsx:4']);
          expect(codes([...report.findings, ...report.warnings])).toEqual([
            'X_UNTRANSLATED_STRING',
            'X_UNTRANSLATED_STRING',
          ]);
        },
      );
    }
  });

  test('a row the gate cannot read is red, never ignored', async () => {
    await withApp({ [SHIPPED_GUARD_CONFIG]: config({ 'raw-fecth': 'off' }) }, async (root) => {
      const findings = (await guardReport(root)).findings;
      expect(codes(findings)).toEqual(['X_CONFIG_INVALID']);
      expect(findings[0]?.cause).toContain('"raw-fecth", not a shipped guard');
      expect(findings[0]?.at).toBe(SHIPPED_GUARD_CONFIG);
    });
  });

  test("x.verify.json's guardBaseline holds a built-in by its name, like any guard", async () => {
    const floor = JSON.stringify({ steps: [], guardBaseline: { 'raw-fetch': 1 } });
    await withApp(
      { [SHIPPED_GUARD_CONFIG]: config(), [VERIFY_FLOOR_FILE]: floor, ...FETCH },
      async (root) => {
        const report = await guardReport(root);
        expect(report.findings).toEqual([]);
        expect(codes(report.warnings)).toEqual(['X_RAW_FETCH']);
      },
    );
    // Off, the guard does not run, so the baseline holds slack for nothing.
    await withApp(
      {
        [SHIPPED_GUARD_CONFIG]: config({ 'raw-fetch': 'off' }),
        [VERIFY_FLOOR_FILE]: floor,
        ...FETCH,
      },
      async (root) => {
        expect(codes((await guardReport(root)).findings)).toEqual(['X_GUARD_BASELINE_STALE']);
      },
    );
  });

  test('an allow row drops the findings inside its glob, counted and never listed', async () => {
    const other = {
      'apps/web/api/other.ts': "export const pong = () => fetch('https://b.test');\n",
    };
    const allowing = (rows: unknown): string =>
      JSON.stringify({ severity: {}, allow: { 'raw-fetch': rows } });
    await withApp(
      {
        [SHIPPED_GUARD_CONFIG]: allowing([
          { glob: 'apps/web/api/vendor.ts', why: 'the SDK owns it' },
        ]),
        ...FETCH,
        ...other,
      },
      async (root) => {
        const report = await guardReport(root);
        expect(report.findings.map((finding) => finding.at)).toEqual(['apps/web/api/other.ts:1']);
        expect(report.warnings).toEqual([]);
        expect(report.allowed).toBe(1);
      },
    );
    // `match` narrows a row to the line that holds it: the same glob, one finding excused.
    await withApp(
      {
        [SHIPPED_GUARD_CONFIG]: allowing([
          { glob: 'apps/web/api/*.ts', why: 'w', match: 'https://b.test' },
        ]),
        ...FETCH,
        ...other,
      },
      async (root) => {
        const report = await guardReport(root);
        expect(report.findings.map((finding) => finding.at)).toEqual(['apps/web/api/vendor.ts:1']);
        expect(report.allowed).toBe(1);
      },
    );
  });

  test('an allow row with no why, and one matching no file, are red — and excuse nothing', async () => {
    const rows = [{ glob: 'apps/gone/**', why: 'moved' }, { glob: 'apps/web/api/vendor.ts' }];
    await withApp(
      { [SHIPPED_GUARD_CONFIG]: JSON.stringify({ allow: { 'raw-fetch': rows } }), ...FETCH },
      async (root) => {
        const report = await guardReport(root);
        expect(codes(report.findings)).toEqual([
          'X_RAW_FETCH',
          'X_GUARD_ALLOW_INVALID',
          'X_GUARD_ALLOW_STALE',
        ]);
        expect(report.allowed).toBe(0);
      },
    );
  });

  test("an allow row never reaches the app's own guard", async () => {
    await withApp(
      {
        [SHIPPED_GUARD_CONFIG]: JSON.stringify({
          severity: { 'raw-fetch': 'off' },
          allow: { 'raw-fetch': [{ glob: 'apps/web/**', why: 'w' }] },
        }),
        'guards/app-raw-fetch.ts': OWN_GUARD.replace(
          "fix: 'x g action a'",
          "fix: 'x g action a', at: 'apps/web/api/vendor.ts:1'",
        ),
        ...FETCH,
      },
      async (root) => {
        const report = await guardReport(root);
        expect(codes(report.findings)).toEqual(['X_APP_RULE']);
        expect(report.allowed).toBe(0);
      },
    );
  });

  test('the parser: every problem named, every good row kept', () => {
    const parsed = parseShippedConfig(
      JSON.stringify({
        severity: { 'raw-fetch': 'off', 'bare-error': 'loud', mine: 'off' },
        extra: 1,
      }),
    );
    expect(parsed.severity).toEqual({ 'raw-fetch': 'off' });
    expect(parsed.problems).toHaveLength(3);
    expect(parseShippedConfig('{').problems).toEqual(['it does not parse as JSON']);
    expect(parseShippedConfig('{}')).toEqual({
      severity: {},
      allow: {},
      problems: [],
      allowProblems: [],
    });
  });

  test('the plan: a copy is vendored, an absent config is legacy, a row is its mode', () => {
    const plan = planBuiltIns(['guards/raw-fetch.ts', 'guards/mine.ts'], undefined);
    expect(plan.vendored).toEqual(['raw-fetch']);
    expect(plan.builtIn).toHaveLength(SHIPPED_GUARD_NAMES.length - 1);
    expect(new Set(plan.builtIn.map((guard) => guard.mode))).toEqual(new Set(['legacy']));
    const rows = planBuiltIns([], { 'raw-fetch': 'off', 'bare-error': 'warning' }).builtIn;
    expect(rows.find((guard) => guard.name === 'raw-fetch')).toBeUndefined();
    expect(rows.find((guard) => guard.name === 'bare-error')?.mode).toBe('warning');
    expect(rows.find((guard) => guard.name === 'raw-colour')?.mode).toBe('default');
  });

  test("a built-in's module is its template's text, under the app's ignored .x/", async () => {
    await withApp({}, async (root) => {
      const path = await materializeGuard(root, 'raw-fetch');
      expect(path.startsWith(join(root, '.x', 'cache', 'guards'))).toBe(true);
      expect(await Bun.file(path).text()).toBe(shippedGuardSource('raw-fetch') ?? '');
      // Asked again: the same path, so a long-lived process imports it once.
      expect(await materializeGuard(root, 'raw-fetch')).toBe(path);
    });
  });
});
