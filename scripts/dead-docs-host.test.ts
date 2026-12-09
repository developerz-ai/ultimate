// The enforcement half of `scripts/dead-docs-host.ts`: this file IS the build error. The gate's
// `unit` step runs every `scripts/**/*.test.ts`, so an `ultimate.dev` URL re-entering shipped source
// fails `bun run verify` with no extra wiring.

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import {
  checkDeadHost,
  deadHostFindingFor,
  deadHostGaps,
  docSites,
  scanDeadHost,
  scanDeadHostDoc,
} from './dead-docs-host';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';

// Reads the real tree, so it runs on the repo-scan backstop rather than Bun's 5000ms
// default — see `REPO_SCAN_TIMEOUT_MS`. A backstop, not an assertion: nothing here is meant
// to take minutes, and a test that does has hung.
setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

const lines = (source: string): readonly number[] =>
  scanDeadHost('packages/x/src/errors.ts', source).map((site) => site.line);

const docLines = (path: string, text: string): readonly number[] =>
  scanDeadHostDoc(path, text).map((site) => site.line);

describe('a link a reader can click, in markdown and YAML', () => {
  test('a markdown link target and an autolink are reported', () => {
    expect(docLines('a.md', 'Built with [Ultimate](https://ultimate.dev). Bun-only.')).toEqual([1]);
    expect(docLines('a.md', 'see\n<https://ultimate.dev/errors>')).toEqual([2]);
  });

  test('a code span naming the host as history is not a link', () => {
    expect(docLines('a.md', '`https://ultimate.dev/errors/<code>` answered 404')).toEqual([]);
  });

  test('a YAML value is reported and a YAML comment is not', () => {
    expect(docLines('.github/x.yml', 'links:\n  - url: https://ultimate.dev/errors')).toEqual([2]);
    expect(docLines('c.yaml', '# was https://ultimate.dev, now the wiki\nurl: x')).toEqual([]);
  });

  test('the doc finding hands over the replacement URL, not a docs: edit', () => {
    const [first] = scanDeadHostDoc('a.md', '[u](https://ultimate.dev)');
    if (first === undefined) expect.unreachable('the scan found the link');
    const finding = deadHostFindingFor({ kind: 'over', pkg: 'a.md', found: 1, pinned: 0, first });
    expect(finding.fix).toContain('https://github.com/developerz-ai/ultimate');
  });

  test('both findings list every site of the gap, never only the first', () => {
    const docs = scanDeadHostDoc(
      'wiki/a.md',
      '[u](https://ultimate.dev)\n\n[v](https://ultimate.dev/x)',
    );
    const [first] = docs;
    if (first === undefined) expect.unreachable('the scan found the links');
    const doc = deadHostFindingFor({
      kind: 'over',
      pkg: 'wiki',
      found: 2,
      pinned: 0,
      first,
      sites: docs,
    });
    expect(doc.cause).toContain('wiki/a.md:1, wiki/a.md:3');
    const gaps = checkDeadHost({
      files: [
        { path: 'packages/x/src/a.ts', source: "const d = 'https://ultimate.dev/errors/A';" },
        { path: 'packages/x/src/b.ts', source: "const d = 'https://ultimate.dev/errors/B';" },
      ],
      pins: {},
    });
    const code = deadHostFindingFor(gaps[0] as never);
    expect(code.cause).toContain('packages/x/src/a.ts:1, packages/x/src/b.ts:1');
  });

  test('this tree links to the host nowhere, and the scan read its docs and workflows', async () => {
    const { sites, files } = await docSites(repoRoot());
    expect(files).toBeGreaterThan(100);
    expect(sites).toEqual([]);
  });
});

describe('a URL the process can emit', () => {
  test('a docs: line is reported, with the line number', () => {
    expect(lines("const e = {\n  docs: 'https://ultimate.dev/errors/X_A',\n};")).toEqual([2]);
  });

  test('a template literal builds one too — that is what docsFor(code) was', () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the input is source text — the literal ${…} is the case under test
    expect(lines('const d = (c) => `https://ultimate.dev/errors/${c}`;')).toEqual([1]);
  });

  test('the finding names errorDocsUrl rather than a second URL to paste', () => {
    const gaps = checkDeadHost({
      files: [
        { path: 'packages/x/src/errors.ts', source: "const d = 'https://ultimate.dev/errors/A';" },
      ],
      pins: {},
    });
    const finding = deadHostFindingFor(gaps[0] as never);
    expect(finding.code).toBe('X_DEAD_DOCS_HOST');
    expect(finding.at).toBe('packages/x/src/errors.ts:1');
    expect(finding.fix).toContain('errorDocsUrl');
    expect(finding.fix).not.toMatch(/ultimate\.dev(?![\w-])/);
    // A project or page link has no code: errorDocsUrl cannot build it, the repository URL can.
    expect(finding.fix).toContain(
      'a link to the project is https://github.com/developerz-ai/ultimate, to a page https://github.com/developerz-ai/ultimate/wiki/<Page>',
    );
    expect(finding.fix).not.toContain(`not an error link, call errorDocsUrl`);
  });
});

describe('what the rule stays silent about', () => {
  /**
   * Twelve files in this tree name the host in prose as the thing that was REMOVED —
   * `packages/core/src/error-codes.ts:26` and `packages/ai/src/errors.ts:71` set that precedent.
   * A comment cannot answer 404.
   */
  test('a host containing the retired hostname is allowed', () => {
    for (const host of [
      'notultimate.dev',
      'ultimate.dev.example',
      'sub.ultimate.dev',
      'other.test/ultimate.dev',
    ]) {
      expect(lines(`const d = 'https://${host}/errors/X_A';`)).toEqual([]);
      expect(scanDeadHostDoc('guide.md', `[docs](https://${host}/errors/X_A)`)).toEqual([]);
    }
  });

  test('a comment naming the host as the thing that went is not a link', () => {
    expect(
      lines('// The `https://ultimate.dev/errors/<code>` links this file built answered 404'),
    ).toEqual([]);
    expect(
      lines(' * declaring a target that does not exist: https://ultimate.dev/errors/<code>'),
    ).toEqual([]);
  });

  /**
   * The false positive an unescaped dot produces, and the reason `DEAD_HOST` is a constant: this
   * exact string is a fixture value in this tree, and `/ultimate.dev/` matches it because `.`
   * matches `-`.
   */
  test("'ultimate-dev-signing-secret' is not the host", () => {
    expect(lines("const s = 'ultimate-dev-signing-secret';")).toEqual([]);
  });

  test('a test file is a test, and its assertions quote what the code used to emit', () => {
    expect(
      checkDeadHost({
        files: [
          {
            path: 'packages/x/src/errors.test.ts',
            source: "expect(e.docs).toBe('https://ultimate.dev/errors/A');",
          },
        ],
        pins: {},
      }),
    ).toEqual([]);
  });
});

describe('the ratchet', () => {
  test('a pin above what the tree holds is stale, with the command that lowers it', () => {
    const gaps = checkDeadHost({
      files: [{ path: 'packages/x/src/a.ts', source: 'const a = 1;' }],
      pins: { x: 2 },
    });
    expect(gaps.map((gap) => gap.kind)).toEqual(['stale']);
    expect(deadHostFindingFor(gaps[0] as never).code).toBe('X_DEAD_DOCS_HOST_PIN_STALE');
  });

  test('an empty corpus is UNSCANNED, never a clean tree', () => {
    expect(deadHostFindingFor(checkDeadHost({ files: [], pins: {} })[0] as never).code).toBe(
      'X_DEAD_DOCS_HOST_UNSCANNED',
    );
  });

  test('and this tree holds no ultimate.dev URL in any shipped string', async () => {
    expect(await deadHostGaps(repoRoot())).toEqual([]);
  });
});
