// The projection that turned `x errors explain` from a shrug into an instruction. What is asserted
// hardest: that a code's answer is the text its own throw site writes, that a pair is only made
// inside ONE object literal, and that the two fallbacks say what they do not know instead of
// naming a command that cannot close the code.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp, no recursive remove and no symlink.
import { mkdtemp, rm, symlink } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { loadErrorCatalog, registeredErrorCodes } from './error-catalog';
import { CLI_ERROR_CODES } from './error-codes';
import { fixProblem } from './error-contract';
import {
  codeFixes,
  codeFixScan,
  loadCodeFixes,
  resetCodeFixes,
  scanScopeFixes,
} from './error-fixes';
import { explainErrorCode } from './mcp-errors';
import { scanCodeFixSites } from './ts-scan';

// The same number `REPO_SCAN_TIMEOUT_MS` (scripts/lib/run.ts) fixes for every whole-repo scan, and
// the same literal `error-catalog.test.ts` already uses here: a package's own suite may not import
// the host monorepo's scripts, so the value is repeated rather than the dependency created.
const REPO_SCAN_MS = 180_000;

const temporary: string[] = [];

afterAll(async () => {
  for (const dir of temporary) await rm(dir, { recursive: true, force: true });
});

async function scopeWith(files: Readonly<Record<string, string>>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'x-fixes-'));
  temporary.push(dir);
  for (const [path, text] of Object.entries(files)) await Bun.write(join(dir, path), text);
  return dir;
}

describe('unit · scanCodeFixSites', () => {
  test('pairs a code with the fix written beside it', () => {
    const source = [
      'export const boom = () =>',
      '  new UltimateError({',
      "    code: 'X_TEAPOT',",
      "    cause: 'the pot is short',",
      "    fix: 'x doctor --json',",
      '  });',
    ].join('\n');
    expect(scanCodeFixSites(source, 'a/src/b.ts')).toEqual([
      { at: 'a/src/b.ts', line: 3, code: 'X_TEAPOT', fix: 'x doctor --json' },
    ]);
  });

  // The whole rule is adjacency. Without it a file declaring five errors would hand every one of
  // them whichever fix the scanner happened to reach first, which is worse than no answer.
  test('never pairs a code with a fix from the object next to it', () => {
    const source = [
      "const a = { code: 'X_ONE', cause: \"c\", fix: 'x verify --json' };",
      "const b = { code: 'X_TWO', cause: 'c' };",
    ].join('\n');
    const sites = scanCodeFixSites(source, 'a/src/b.ts');
    expect(sites.find((site) => site.code === 'X_ONE')?.fix).toBe('x verify --json');
    expect(sites.find((site) => site.code === 'X_TWO')).toEqual({
      at: 'a/src/b.ts',
      line: 2,
      code: 'X_TWO',
    });
  });

  // A fix with two literals needs a parser to read: `'a' + 'b'` is one string and `p ? 'a' : 'b'`
  // is two, and publishing one branch as the whole fix is a command that does the wrong half.
  test('reports the site with no fix when the fix has more than one literal', () => {
    const ternary = "throw x({ code: 'X_ONE', fix: p ? 'x dev --json' : 'x doctor --json' });";
    expect(scanCodeFixSites(ternary, 'a/src/b.ts')).toEqual([
      { at: 'a/src/b.ts', line: 1, code: 'X_ONE' },
    ]);
    const computed = "throw x({ code: 'X_TWO', fix: fixFor(input) });";
    expect(scanCodeFixSites(computed, 'a/src/b.ts')).toEqual([
      { at: 'a/src/b.ts', line: 1, code: 'X_TWO' },
    ]);
  });

  // The contract's own 3-line rendering appears verbatim in doc blocks all over this repo.
  test('reads neither a code nor a fix out of a comment', () => {
    const source = ["// code: 'X_ONE', fix: 'x verify --json'", 'export const nothing = 1;'].join(
      '\n',
    );
    expect(scanCodeFixSites(source, 'a/src/b.ts')).toEqual([]);
  });

  // The same resolution `scanCodeDeclarations` performs, in the reader `x errors explain` uses:
  // a code the manifest can see and this scan cannot is a code the CLI refuses to explain.
  test('resolves a code written as a module-scope const, and keeps its fix', () => {
    const source = [
      "const STALE = 'X_DOC_STALE';",
      "throw new UltimateError({ code: STALE, fix: 'x verify --json' });",
    ].join('\n');
    expect(scanCodeFixSites(source, 'a/src/b.ts')).toEqual([
      { at: 'a/src/b.ts', line: 2, code: 'X_DOC_STALE', fix: 'x verify --json' },
    ]);
  });

  // `@ultimat3/db` raises every SQLSTATE-classified code through ONE `new DbError({ code, fix:
  // SQLSTATE_FIXES[code] })`: no `code:` literal anywhere, so `x errors explain X_DB_SCHEMA_STALE`
  // answered "nothing raises it" while the dev page showed it. The table entry IS the raise site.
  test('a code-keyed fix table names each code it holds as a raise site, with its fix', () => {
    const source = [
      'const SQLSTATE_FIXES = Object.freeze<Record<DbSqlStateCode, string>>({',
      '  X_DB_SCHEMA_STALE:',
      '    \'x db gen "<what changed>" && x db migrate   # the entity is ahead of the schema; \' +',
      "    'only the migrate half when it exists',",
      "  X_DB_LOCK_TIMEOUT: 'x db diagnostics --json',",
      '});',
      'export const DB_TITLES = {',
      "  X_DB_SCHEMA_STALE: 'the statement names a table or column the database does not have',",
      '};',
    ].join('\n');
    const sites = scanCodeFixSites(source, 'db/src/errors.ts');
    expect(sites.map((site) => [site.code, site.line])).toEqual([
      ['X_DB_SCHEMA_STALE', 2],
      ['X_DB_LOCK_TIMEOUT', 5],
    ]);
    // Literals joined by `+` are one fix line written over two source lines.
    expect(sites[0]?.fix).toBe(
      'x db gen "<what changed>" && x db migrate   # the entity is ahead of the schema; only the migrate half when it exists',
    );
    expect(sites[1]?.fix).toBe('x db diagnostics --json');
  });

  test(
    'the shipped db package: X_DB_SCHEMA_STALE has a raise site',
    async () => {
      const index = await scanScopeFixes(join(import.meta.dir, '../..'));
      expect(index.get('X_DB_SCHEMA_STALE')?.[0]?.at).toBe('@ultimat3/db/src/errors.ts');
    },
    REPO_SCAN_MS,
  );

  test('a top-level assignment is not an object literal, so it pairs with nothing', () => {
    const source = [
      "const code = 'X_ONE';",
      "export const other = { fix: 'x verify --json' };",
    ].join('\n');
    expect(scanCodeFixSites(source, 'a/src/b.ts')).toEqual([]);
  });
});

describe('unit · scanScopeFixes', () => {
  test('walks a scope and names each site the way x docs names a file', async () => {
    const scope = await scopeWith({
      'render/src/errors.ts': "throw x({ code: 'X_TEAPOT', fix: 'x routes --json' });",
      'render/src/errors.test.ts': "throw x({ code: 'X_FROM_A_TEST', fix: 'no' });",
    });
    const index = await scanScopeFixes(scope);
    expect(index.get('X_TEAPOT')).toEqual([
      { at: '@ultimat3/render/src/errors.ts', line: 1, code: 'X_TEAPOT', fix: 'x routes --json' },
    ]);
    // A test file's throw sites are fixtures, not the framework's instructions.
    expect(index.get('X_FROM_A_TEST')).toBeUndefined();
  });

  // `Bun.Glob.scan` does not follow directory symlinks unless told to, and a package directory
  // under `node_modules/@ultimat3` is a symlink under `bun link` and under any workspace an app
  // resolves without realpath. The default answer there was an empty index and no sign of one.
  test('a linked package is walked, not skipped', async () => {
    const real = await scopeWith({
      'render/src/errors.ts': "throw x({ code: 'X_TEAPOT', fix: 'x routes --json' });",
    });
    const linked = await mkdtemp(join(tmpdir(), 'x-fixes-link-'));
    temporary.push(linked);
    await symlink(join(real, 'render'), join(linked, 'render'), 'dir');
    expect([...(await scanScopeFixes(linked)).keys()]).toEqual(['X_TEAPOT']);
  });

  // `${…}` is a value only the throw site has. Blanked to the same `<value>` the `errors` step
  // judges a fix line in, so the two surfaces read one string identically.
  test('blanks an interpolation the way the gate does', async () => {
    const scope = await scopeWith({
      // Written as a template with an escaped `\${`, so the fixture holds a real interpolation
      // without this file itself containing a `${` inside a plain string (`noTemplateCurlyInString`).
      'render/src/errors.ts': `throw x({ code: 'X_TEAPOT', fix: \`x g island \${name}\` });`,
    });
    expect((await scanScopeFixes(scope)).get('X_TEAPOT')?.[0]?.fix).toBe('x g island <value>');
  });

  // `x errors explain` asks for one code, and lexing the whole framework for it was 80 % of the run.
  test('asked for one code, answers its sites as the whole index does, and no other code', async () => {
    const scope = await scopeWith({
      'render/src/a.ts':
        "const HOT = 'X_TEAPOT';\nthrow x({ code: HOT, fix: 'x a' });\nthrow x({ code: 'X_CUP', fix: 'x b' });",
      'render/src/b.ts': "export const TEA_FIXES = { X_TEAPOT: 'x c' };",
      'render/src/c.ts': "throw x({ code: 'X_TEAPOT_COLD', fix: 'x d' });",
    });
    const whole = await scanScopeFixes(scope);
    expect(whole.get('X_TEAPOT')).toHaveLength(2);
    expect([...(await scanScopeFixes(scope, 'X_TEAPOT'))]).toEqual([
      ['X_TEAPOT', whole.get('X_TEAPOT') ?? []],
    ]);
    expect([...(await scanScopeFixes(scope, 'X_ABSENT'))]).toEqual([]);
  });
});

// One process may explain a code and then list them all (an MCP host, this suite): a one-code read
// kept as THE index would report every other code as raised nowhere.
describe('unit · loadCodeFixes for one code', () => {
  test(
    'reads that code, keeps the ones read before it, and never stands in for the whole index',
    async () => {
      resetCodeFixes();
      const one = await loadCodeFixes('X_DB_DRIFT');
      expect([...one.keys()]).toEqual(['X_DB_DRIFT']);
      expect(codeFixScan()).toBe('read');
      await loadCodeFixes('X_UNAUTHENTICATED');
      expect([...codeFixes().keys()].sort()).toEqual(['X_DB_DRIFT', 'X_UNAUTHENTICATED']);
      const whole = await loadCodeFixes();
      expect(whole.size).toBeGreaterThan(300);
      expect(whole.get('X_DB_DRIFT')).toEqual(one.get('X_DB_DRIFT'));
      // Loaded whole, a one-code ask is answered from it.
      expect(await loadCodeFixes('X_DB_DRIFT')).toBe(whole);
      expect(codeFixes()).toBe(whole);
    },
    REPO_SCAN_MS,
  );
});

describe('unit · errors.explain projects the throw site', () => {
  test(
    'a framework code answers with the fix its own source writes',
    async () => {
      await Promise.all([loadErrorCatalog(), loadCodeFixes()]);
      // `@ultimat3/mcp` raises this in exactly one place, so the answer is that line verbatim —
      // no note, no gate command, nothing this table wrote down a second time.
      expect(explainErrorCode('X_MCP_TOOL_UNSAFE')?.fix).toBe(
        "policy: '<resource>:<verb>'   // on the tool, reusing the permission its action uses",
      );
      expect(codeFixes().get('X_MCP_TOOL_UNSAFE')?.[0]?.at).toBe('@ultimat3/mcp/src/errors.ts');
    },
    REPO_SCAN_MS,
  );

  test(
    'the overwhelming majority of registered codes now carry a real instruction',
    async () => {
      const [, index] = await Promise.all([loadErrorCatalog(), loadCodeFixes()]);
      const projected = [...index.values()].filter((sites) =>
        sites.some((site) => site.fix !== undefined),
      );
      // A floor, not an equality: codes come and go, and a test that had to be edited on every new
      // error would be edited without being read. It fails the moment the projection stops working.
      expect(projected.length).toBeGreaterThan(150);
    },
    REPO_SCAN_MS,
  );

  test(
    'no answer is the generic gate command any more',
    async () => {
      await Promise.all([loadErrorCatalog(), loadCodeFixes()]);
      // The single line that stood for 327 codes. `X_UNAUTHENTICATED` is the clearest case: the
      // gate never raises it, so "x verify --json" reported green and left the reader where they
      // started.
      expect(explainErrorCode('X_UNAUTHENTICATED')?.fix).not.toBe('x verify --json');
      expect(explainErrorCode('X_TIMEOUT')?.fix).not.toBe('x verify --json');
    },
    REPO_SCAN_MS,
  );

  test(
    'every answer it can give is a line the error contract accepts',
    async () => {
      const [, index] = await Promise.all([loadErrorCatalog(), loadCodeFixes()]);
      const offenders: string[] = [];
      for (const code of index.keys()) {
        const fix = explainErrorCode(code)?.fix;
        if (fix === undefined) continue;
        const problem = fixProblem(fix);
        if (problem !== undefined) offenders.push(`${code}: ${problem}`);
      }
      expect(offenders).toEqual([]);
    },
    REPO_SCAN_MS,
  );
});

/**
 * A registered, non-CLI code the throw-site index holds no entry for — DERIVED, never named.
 *
 * `X_DRAINING` was the literal here until `endOfLiteral` stopped reading a lone apostrophe as a
 * string opener: the desync blanked the rest of `packages/http/src/errors.ts`, so `draining()` at
 * its line 426 was invisible and this suite asserted a premise the source disproves. Any code with
 * no readable site exercises the same branch, and no single code gaining one falsifies it again.
 * A CLI code is excluded because `CLI_FIXES` answers those and the fallback never runs.
 */
async function unindexedCode(): Promise<string> {
  const [registered] = await Promise.all([registeredErrorCodes(), loadCodeFixes()]);
  const found = [...registered]
    .sort()
    .find(
      (code) => !codeFixes().has(code) && !(CLI_ERROR_CODES as readonly string[]).includes(code),
    );
  // Not a silent skip: every code having a readable site is a real change to what this branch
  // means, and it should be read here rather than pass as a test that stopped testing anything.
  expect(found).toBeDefined();
  return found ?? '';
}

describe('unit · the three honest fallbacks', () => {
  test(
    'a code whose throw site computes its fix leads with the file, and with no verb',
    async () => {
      await Promise.all([loadErrorCatalog(), loadCodeFixes()]);
      // Render builds this one from the route's own declared modes, so there is no literal to read.
      const fix = explainErrorCode('X_ROUTE_MODE_INVALID')?.fix ?? '';
      expect(fix).toStartWith('@ultimat3/render/src/errors.ts:');
      expect(fix).not.toContain('x verify --json');
      // `open …` read as a program: `open(1)` on macOS, `xdg-open` on Linux, `command not found`
      // on a CI runner. There is no command for this condition, and inventing one is the same
      // axiom-4 failure as the gate command this replaced — one step further along.
      expect(fix).not.toMatch(/^(open|edit|view|cat|less|vim|code)\b/);
      expect(fixProblem(fix)).toBeUndefined();
    },
    REPO_SCAN_MS,
  );

  // Loaded, NOT reset. `resetCodeFixes()` empties the index for every code alike, so the assertion
  // would have held for a reason that has nothing to do with the branch under test — it would
  // still pass if the framework grew a readable throw site for the code tomorrow.
  test(
    'a code the throw-site index holds nothing for says so instead of naming a command',
    async () => {
      const code = await unindexedCode();
      expect(codeFixes().get(code)).toBeUndefined();
      expect(codeFixScan()).toBe('read');
      const fix = explainErrorCode(code)?.fix ?? '';
      // Never "nothing raises it": a code raised from a computed value has no site a text scan
      // can read, and the claim told the reader of a live X_DB_SCHEMA_STALE it did not exist.
      expect(fix).toContain(`no throw site in the installed framework spells ${code}`);
      expect(fix).not.toContain('nothing in the installed framework raises');
      expect(fixProblem(fix)).toBeUndefined();
    },
    REPO_SCAN_MS,
  );

  // The third case is the one an empty index used to be indistinguishable from: nothing LOOKED.
  // Asserting the same code both ways is what proves the two lines are chosen by `codeFixScan()`
  // and not by the code. Last in the file, because it leaves the index reset.
  test(
    'an unread index says the packages could not be read, never that nothing raises the code',
    async () => {
      const code = await unindexedCode();
      resetCodeFixes();
      expect(codeFixScan()).toBe('unread');
      const fix = explainErrorCode(code)?.fix ?? '';
      expect(fix).toContain('could not be read');
      expect(fix).not.toContain('no throw site in the installed framework spells');
      expect(fixProblem(fix)).toBeUndefined();
    },
    REPO_SCAN_MS,
  );
});
