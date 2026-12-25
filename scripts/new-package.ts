#!/usr/bin/env bun

// Scaffold a framework package from the contract's templates: the same files, the same
// package.json shape, a real error class and two tests that would catch a regression.
//
//   bun run scripts/new-package.ts seo --tier 1 --description "Metadata, sitemaps, robots"
//   bun run scripts/new-package.ts seo --only CLAUDE.md      # fill in one missing contract file

// why: existsSync — the target is a DIRECTORY, and `Bun.file().exists()` answers false for one;
// readFileSync — the LICENSE text feeds a synchronous template list; `join` — Bun has no joiner.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeReferencePath } from '@ultimat3/cli';
import { frameworkVersion, renderFixShellArg } from '@ultimat3/core';
// The leaf, not the CLI barrel: the floor the shipped `x` enforces, and what `x new` writes as an
// app's `engines.bun` (`scaffold-repo.ts`) — the source `scripts/bun-pin.test.ts` reads it from.
import { REQUIRED_BUN } from '../packages/cli/src/app-root';
import { writeGenerated } from '../packages/cli/src/write-generated';
import { flagString, parseScriptArgs } from './lib/args';
import type { Finding } from './lib/log';
import { report } from './lib/log';
import { repoRoot } from './lib/run';
import { ABOVE_TABLE, allowedTiersFor, TIER_OF, TIERS, tierOf } from './lib/tiers';
import { WIKI_ROOT } from './package-front';

/**
 * The grant, copied rather than referenced. npm packs a `files` entry per package directory and
 * silently drops one with no file behind it, so a package that points at the repo root's LICENSE
 * publishes the MIT claim in its manifest and none of the text — which is how all 28 shipped
 * before the gate learned to check.
 */
const license = (): string => readFileSync(join(repoRoot(), 'LICENSE'), 'utf-8');

interface Template {
  readonly path: string;
  readonly contents: string;
  /** The sibling this file is a relative symlink to; `contents` is what stands in where none can be made. */
  readonly link?: string;
}

const upper = (name: string): string => name.toUpperCase().split('-').join('_');
const pascal = (name: string): string =>
  name
    .split('-')
    .map((part) => `${part[0]?.toUpperCase() ?? ''}${part.slice(1)}`)
    .join('');

/**
 * The manifest, built as a value and serialised — a `--description` with a quote, a backslash or a
 * newline was interpolated raw into a template and produced a `package.json` no install could
 * read. Two-space output with every object expanded is also exactly what Biome prints for JSON,
 * so a scaffolded manifest passes `bun run lint` without a `--write` first.
 */
export function packageJson(name: string, description: string): string {
  return `${JSON.stringify(
    {
      name: `@ultimat3/${name}`,
      version: frameworkVersion(),
      description,
      // `scripts/package-front.ts` refuses a publishable package without both. The wiki's front page
      // until the package has a page of its own; then point it there, and the README's link with it.
      keywords: ['ultimate', 'bun', 'framework', name],
      homepage: WIKI_ROOT,
      license: 'MIT',
      type: 'module',
      repository: {
        type: 'git',
        url: 'git+https://github.com/developerz-ai/ultimate.git',
        directory: `packages/${name}`,
      },
      publishConfig: { access: 'public', provenance: true },
      exports: { '.': './src/index.ts' },
      files: ['src', '!src/**/*.test.ts', '!src/**/*-fixture.ts', 'README.md', 'LICENSE'],
      // The floor the shipped `x` enforces and `x new` writes into an app (`scripts/bun-pin.test.ts`).
      engines: { bun: `>=${REQUIRED_BUN}` },
      scripts: { typecheck: 'tsc --noEmit -p tsconfig.json', test: 'bun test' },
      dependencies: {},
    },
    null,
    2,
  )}\n`;
}

export function packageTemplates(name: string, tier: number, description: string): Template[] {
  const Name = pascal(name);
  const brief = `# @ultimat3/${name} — boundary

Tier ${tier}. May import tiers ${allowedTiersFor(tier)}. Never sideways, never upward.

| Rule | Detail |
|---|---|
| Exports | \`src/index.ts\`, explicit, no \`export *\` |
| Errors | \`src/errors.ts\`, subclass \`UltimateError\`, never a bare \`Error\` |
| Files | one responsibility each, < 200 lines, tests beside the source |

Commands: \`bun test ./packages/${name}/\` (the \`./\` matters: a bare path is a substring filter), \`bunx tsc --noEmit -p tsconfig.json\`.
`;
  return [
    {
      path: 'package.json',
      contents: packageJson(name, description),
    },
    {
      path: 'LICENSE',
      contents: license(),
    },
    {
      path: 'tsconfig.json',
      contents: `{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": {
    "rootDir": "src",
    "outDir": "dist",
    "composite": true
  },
  "include": ["src/**/*"],
  "exclude": ["src/**/*.test.ts"]
}
`,
    },
    {
      path: 'README.md',
      contents: `# @ultimat3/${name}

${description}

\`\`\`sh
bun add @ultimat3/${name}
\`\`\`

\`\`\`ts
import { ${upper(name)}_ERROR_CODES } from '@ultimat3/${name}';

console.log(${upper(name)}_ERROR_CODES); // replace with the package's smallest real use
\`\`\`

Guide: [the wiki](${WIKI_ROOT}).

## What it owns

| Module | Owns |
|---|---|
| \`src/index.ts\` | the explicit public API |
| \`src/errors.ts\` | this package's X_* codes |

## Boundary

Tier ${tier}. May import tiers ${allowedTiersFor(tier)} only — enforced by
\`bun run scripts/boundaries.ts\`.

## Errors

\`X_${upper(name)}_INVALID\`
`,
    },
    { path: 'CLAUDE.md', contents: brief },
    // Under the name other agents load, after its target. Where Windows refuses a link the file holds
    // the target's NAME, as git checks a link out there: the brief itself would be a second source,
    // and the two would drift. `agents-md-link.test.ts` says how to commit it as the link it is.
    { path: 'AGENTS.md', contents: 'CLAUDE.md', link: 'CLAUDE.md' },
    {
      path: 'src/errors.ts',
      contents: `// The X_* codes owned by @ultimat3/${name}. Each names the exact change that resolves it.
//
// No \`docs:\` line, and that is deliberate: \`UltimateError\`'s constructor resolves the registered
// descriptor, whose default is \`errorDocsUrl\` in @ultimat3/core. A URL written out here is a
// second answer to a question core already answers, and the last one went stale host and all.
import { registerErrorCodes, UltimateError } from '@ultimat3/core';

// The shape \`bun run new-error-code\` adds to: the owned array, the TITLES beside it, and the
// registration. A package written another way is refused by that generator, so it is written this
// way from the first file.
export const ${upper(name)}_ERROR_CODES = [
  // Kept multi-line, a comment holding it open: the generator appends one line per code.
  'X_${upper(name)}_INVALID',
] as const;

export type ${Name}ErrorCode = (typeof ${upper(name)}_ERROR_CODES)[number];

export const ${upper(name)}_ERROR_TITLES: Readonly<Record<${Name}ErrorCode, string>> = {
  X_${upper(name)}_INVALID: 'an input @ultimat3/${name} refuses is invalid',
};

registerErrorCodes(
  Object.fromEntries(
    Object.entries(${upper(name)}_ERROR_TITLES).map(([code, title]) => [code, { title }]),
  ),
  { owner: 'framework' },
);

export class ${Name}InvalidError extends UltimateError {
  constructor(input: { cause: string; fix: string }) {
    super({
      code: 'X_${upper(name)}_INVALID',
      cause: input.cause,
      fix: input.fix,
    });
  }
}
`,
    },
    {
      path: 'src/index.ts',
      contents: `// Public API of @ultimat3/${name}. Explicit re-exports only.

export type { ${Name}ErrorCode } from './errors';
export { ${upper(name)}_ERROR_CODES, ${Name}InvalidError } from './errors';
`,
    },
    {
      path: 'src/errors.test.ts',
      contents: `import { describe, expect, test } from 'bun:test';
import { ${upper(name)}_ERROR_CODES, ${Name}InvalidError } from './errors';

describe('unit · @ultimat3/${name} errors', () => {
  test('the error carries a stable code, a cause and a fix', () => {
    const error = new ${Name}InvalidError({ cause: 'because', fix: 'x doctor --json' });
    expect(error).toBeUltimateError('X_${upper(name)}_INVALID');
    expect(error.fix).toBe('x doctor --json');
  });

  test('every declared code is namespaced and screaming snake case', () => {
    for (const code of ${upper(name)}_ERROR_CODES) {
      expect(code).toMatch(/^X_[A-Z0-9_]+$/);
    }
  });
});
`,
    },
  ];
}

/** The root solution config, which is also the one file this scaffolder edits rather than writes. */
export const ROOT_TSCONFIG = 'tsconfig.json';

/**
 * The root `references` array with `packages/<name>` in it, or `undefined` when the file is not a
 * config this can rewrite. A scaffolded package used to land with its own `tsconfig.json` and no
 * entry here, so `tsc -b` — the `typecheck` step — never compiled it: the package shipped, and the
 * only thing that would have said so was a human remembering.
 *
 * Sorted and re-serialised at 2-space indent, which is what the file already is, so scaffolding
 * shows up as one added entry and never as a reformat. Returned rather than written, so the
 * decision is testable without a repo on disk.
 */
export function withPackageReference(source: string, name: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const config = parsed as { references?: unknown };
  const references = config.references;
  if (!Array.isArray(references)) return undefined;
  const path = `./packages/${name}`;
  // Read defensively: a malformed entry is something to sort past, never something to crash on.
  // Normalized through the CLI's own rule, never a `===` on the canonical spelling: `packages/jobs`
  // and `./packages/jobs/` are the same project to `tsc` and to `checkRootReferences`, so comparing
  // raw text here appended a second entry for a package the gate already reads as referenced.
  const pathOf = (entry: unknown): string => {
    if (typeof entry !== 'object' || entry === null) return '';
    const value = (entry as { path?: unknown }).path;
    return typeof value === 'string' ? normalizeReferencePath(value) : '';
  };
  if (references.some((entry) => pathOf(entry) === normalizeReferencePath(path))) return source;
  // Code-unit order, not `localeCompare`: a locale that ignores `-` and `/` would order
  // `create-ultimate` against `core` differently from the file this is rewriting.
  const next = [...references, { path }].sort((a, b) => (pathOf(a) < pathOf(b) ? -1 : 1));
  return `${JSON.stringify({ ...config, references: next }, null, 2)}\n`;
}

export const TIER_NUMBERS: readonly number[] = Object.keys(TIERS)
  .map(Number)
  .sort((a, b) => a - b);

/**
 * `--tier` as a real tier, or a refusal. It used to be `Number.parseInt` with no guard, so
 * `--tier abc` scaffolded a package whose own CLAUDE.md said "Tier NaN. May import tiers 0-5" —
 * and `--tier 1` scaffolded "May import tiers 0-5" too, because the allowed range was derived from
 * the package NAME and a package being created is in no tier table yet.
 */
export function tierProblem(raw: string | undefined, name: string): string | undefined {
  // No flag used to fall back to `tierOf(name)`, which answers `UNLISTED_TIER` for a name in no
  // table — a scaffold claiming "may import tiers 0-5", i.e. every package in the framework.
  if (raw === undefined) {
    return TIER_OF.has(name) || Object.hasOwn(ABOVE_TABLE, name)
      ? undefined
      : `--tier is required: ${name} is in no tier table, so it has no tier to default to`;
  }
  if (!/^\d+$/.test(raw) || !TIER_NUMBERS.includes(Number.parseInt(raw, 10))) {
    return `--tier ${raw} is not one of ${TIER_NUMBERS.join(', ')}`;
  }
  return undefined;
}

/**
 * The name is a directory under `packages/` and the part after `@ultimat3/`, so it is kebab-case
 * and nothing else. Unchecked, `../../x` was joined under `packages/` and written wherever it led.
 */
export function nameProblem(name: string): string | undefined {
  return /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name)
    ? undefined
    : `the package name must be kebab-case (a-z, 0-9, single hyphens, a letter first), and "${name}" is not`;
}

function readTier(raw: string | undefined, name: string, json: boolean): number {
  const problem = tierProblem(raw, name);
  if (problem !== undefined) {
    report(
      {
        ok: false,
        script: 'new-package',
        summary: 'a package needs a real tier before it needs a file',
        findings: [
          {
            code: 'X_CLI_BAD_FLAG',
            cause: problem,
            fix: `bun run scripts/new-package.ts ${renderFixShellArg(name, '<name>')} --tier 1`,
          },
        ],
      },
      json,
    );
  }
  return raw === undefined ? tierOf(name) : Number.parseInt(raw, 10);
}

/**
 * `--only` naming no template. ONE template in the command and the whole list in the cause: the
 * list joined with `|` pasted as a pipeline, every path after the first run as a command.
 */
export function unknownTemplateFinding(
  name: string,
  only: string,
  all: readonly { readonly path: string }[],
): Finding {
  return {
    code: 'X_CLI_BAD_FLAG',
    cause: `--only ${only} is not one of the package templates: ${all.map((file) => file.path).join(', ')}`,
    fix: `bun run scripts/new-package.ts ${renderFixShellArg(name, '<name>')} --only ${renderFixShellArg(all[0]?.path, '<template>')}`,
  };
}

if (import.meta.main) {
  const args = parseScriptArgs(Bun.argv.slice(2));
  const root = repoRoot();
  const name = args.positionals[0];
  if (name === undefined) {
    report(
      {
        ok: false,
        script: 'new-package',
        summary: 'a package name is required',
        findings: [
          {
            code: 'X_CLI_BAD_FLAG',
            cause: 'no package name given',
            fix: 'bun run scripts/new-package.ts seo --tier 1',
          },
        ],
      },
      args.json,
    );
  }
  const badName = nameProblem(name);
  if (badName !== undefined) {
    report(
      {
        ok: false,
        script: 'new-package',
        summary: 'a package name is a kebab-case directory name',
        findings: [
          {
            code: 'X_CLI_BAD_FLAG',
            cause: badName,
            fix: 'bun run scripts/new-package.ts my-package --tier 1',
          },
        ],
      },
      args.json,
    );
  }
  const dir = join(root, 'packages', name);
  const tier = readTier(flagString(args, 'tier'), name, args.json);
  const description = flagString(args, 'description') ?? 'One line about what this package owns';

  // `--only <path>` fills in one missing contract file in a package that already exists, which is
  // what the `package-shape` verify step tells you to run.
  const only = flagString(args, 'only');
  if (existsSync(dir) && only === undefined) {
    report(
      {
        ok: false,
        script: 'new-package',
        summary: `packages/${name} already exists`,
        findings: [
          {
            code: 'X_GENERATE_CONFLICT',
            cause: `packages/${name} is already a directory`,
            fix: `bun run scripts/new-package.ts ${renderFixShellArg(name, '<name>')} --only README.md   # or pick another name`,
            at: `packages/${name}`,
          },
        ],
      },
      args.json,
    );
  }

  const all = packageTemplates(name, tier, description);
  const files = only === undefined ? all : all.filter((file) => file.path === only);
  if (files.length === 0) {
    report(
      {
        ok: false,
        script: 'new-package',
        summary: `no template named ${only ?? ''}`,
        findings: [unknownTemplateFinding(name, only ?? '', all)],
      },
      args.json,
    );
  }
  for (const file of files) {
    if (existsSync(join(dir, file.path))) continue;
    await writeGenerated(dir, file);
  }

  // The build graph is part of the scaffold, not a follow-up: a package outside the root
  // `references` is a package `tsc -b` never compiles, and the `typecheck` step is `tsc -b`.
  const rootConfig = join(root, ROOT_TSCONFIG);
  const before = await Bun.file(rootConfig).text();
  const after = withPackageReference(before, name);
  if (after === undefined) {
    report(
      {
        ok: false,
        script: 'new-package',
        summary: `packages/${name} was written, but ${ROOT_TSCONFIG} could not be rewritten`,
        findings: [
          {
            code: 'X_GENERATE_CONFLICT',
            cause: `${ROOT_TSCONFIG} does not read as a solution config with a "references" array, so packages/${name} is outside the build graph`,
            fix: `{ "path": "./packages/${name}" }   // add to the "references" array in ${ROOT_TSCONFIG}`,
            at: ROOT_TSCONFIG,
          },
        ],
      },
      args.json,
    );
  }
  if (after !== before) await Bun.write(rootConfig, after);

  report(
    {
      ok: true,
      script: 'new-package',
      summary: `packages/${name} scaffolded at tier ${tier}`,
      lines: [
        ...files.map((file) => `  + packages/${name}/${file.path}`),
        ...(after === before ? [] : [`  ~ ${ROOT_TSCONFIG} references ./packages/${name}`]),
      ],
      data: { name, tier, files: files.map((file) => file.path), referenced: true },
    },
    args.json,
  );
}
