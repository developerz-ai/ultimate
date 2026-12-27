#!/usr/bin/env bun
// Generate `docs/architecture/guards.md` from the guards' own headers — command (in the form that
// reports, never one that writes), what it refuses, the codes it emits — and refuse a committed
// page that has drifted from them.
//
// Root `CLAUDE.md` carried ~30 hand-written guard rows, each restating a header that already said
// the same thing, and each free to go stale on its own (the `catch-render` row named the wrong gate
// step for a release). A page generated from the headers cannot disagree with them.
//
//   bun run scripts/guards-doc.ts [--check | --write] [--json]

// why: host-separator paths to each script; Bun ships no path API.
import { join, posix } from 'node:path';
import { stripComments } from '../packages/core/src/source-mask';
import { asksToWrite, parseScriptArgs } from './lib/args';
import type { Finding } from './lib/log';
import { report } from './lib/log';
import { repoRoot } from './lib/run';
import { headerSentence } from './lib/script-usage';

const SCRIPT = 'guards-doc';
export const GUARDS_PAGE = 'docs/architecture/guards.md';
const FIX = 'bun run scripts/guards-doc.ts --write';

export interface Guard {
  readonly command: string;
  readonly file: string;
  readonly refuses: string;
  readonly codes: readonly string[];
}

/** Every quoted `X_*` literal outside a comment: the codes the file can put on a finding. */
const codesIn = (source: string): readonly string[] =>
  [
    ...new Set(
      [...stripComments(source).matchAll(/['"`](X_[A-Z0-9_]+)['"`]/g)].map((m) => m[1] ?? ''),
    ),
  ]
    .filter((code) => code !== '')
    .sort();

/**
 * A module by its top-level declarations, `''` being its statements, and what each name it imports
 * is called in which module of `scripts/`. Biome-formatted, so only a statement starts a line.
 */
interface ModuleText {
  readonly parts: ReadonlyMap<string, string>;
  readonly imports: ReadonlyMap<string, { readonly lib: string; readonly name: string }>;
  /** `import './lib/x'`: loaded for what it does, so all of it counts. */
  readonly loaded: readonly string[];
}

const DECLARED =
  /^(?:export )?(?:async )?(?:function\*?|const|let|class|interface|type|enum) ([\w$]+)/;
const FROM_LIB =
  /^(?:import|export)\s*(?:type\s*)?(?:\{([^}]*)\}\s*from\s*)?['"](\.{1,2}\/[a-z0-9/-]+)(?:\.ts)?['"]/;

function moduleText(source: string, path: string): ModuleText {
  const parts = new Map<string, string>();
  const imports = new Map<string, { readonly lib: string; readonly name: string }>();
  const loaded: string[] = [];
  for (const part of stripComments(source).split(/^(?=[a-z])/m)) {
    const [, names, from] = FROM_LIB.exec(part) ?? [];
    const lib = from === undefined ? '' : `${posix.join(posix.dirname(path), from)}.ts`;
    // What is imported from outside of `scripts/` is the framework's, whose codes are its own.
    if (!lib.startsWith('scripts/')) {
      const name = DECLARED.exec(part)?.[1] ?? '';
      parts.set(name, `${parts.get(name) ?? ''}${part}`);
    } else if (names === undefined) loaded.push(lib);
    else {
      for (const [, name = '', as = name] of names.matchAll(/([\w$]+)(?:\s+as\s+([\w$]+))?/g))
        imports.set(as, { lib, name });
    }
  }
  return { parts, imports, loaded };
}

/**
 * Shared infrastructure every guard leans on, contributing NO codes to a row: flag parsing
 * (`X_CLI_BAD_FLAG`), the subprocess boundary (`X_CLI_UNEXPECTED`), the corpus floor
 * (`X_CORPUS_UNSCANNED`), the ratchet, the workspace and tier tables. Listed by name — measured
 * 2026-10-03, `args` and `run` are imported by 63 and 59 of 74 guards — because a row that repeats
 * them on every line says nothing about the guard it is on.
 */
export const SHARED_LIBS: ReadonlySet<string> = new Set(
  [
    'app-select',
    'args',
    'corpus',
    'doc-citations',
    'log',
    'ratchet',
    'ratchet-sites',
    'run',
    'script-argv',
    'script-usage',
    'tiers',
    'verify-args',
    'workspaces',
  ].map((name) => `scripts/lib/${name}.ts`),
);

/**
 * A pin table (`scripts/lib/*-pins.ts`, `pin-raises`' own glob) is data: its `reason` sentences
 * NAME codes (`X_VERIFY_STEP_TIMEOUT`) and raise none. So are the lists beside `error-map.ts`.
 */
const contributesCodes = (lib: string): boolean =>
  !SHARED_LIBS.has(lib) && !/(?:-pins|\/error-map-[a-z-]+)\.ts$/.test(lib);

/**
 * The codes a script can raise: its own, and those of each declaration in `scripts/` it reaches by
 * name, through as many modules as that takes. By declaration and not by module: `registry-audit`
 * takes one sentence from `lib/release-preflight.ts` and runs none of its checks.
 */
export function codeReader(root: string): (file: string) => Promise<readonly string[]> {
  const modules = new Map<string, Promise<ModuleText>>();
  const read = (file: string): Promise<ModuleText> => {
    const known = modules.get(file) ?? readModule(root, file);
    modules.set(file, known);
    return known;
  };
  return async (file) => {
    // Beside a script only what is named after it is part of it: `preflight-step.ts` of `preflight.ts`.
    const ownPart = (lib: string): boolean =>
      lib.startsWith('scripts/lib/') || lib.startsWith(file.replace(/\.ts$/, '-'));
    const codes = new Set<string>();
    // `undefined` is the whole module: the script itself, or one loaded for what it does.
    const reached = new Set([key(file, undefined)]);
    for (const one of reached) {
      const [at = '', name] = one.split('#');
      const { parts, imports, loaded } = await read(at);
      const text = name === undefined ? [...parts.values()].join('') : (parts.get(name) ?? '');
      for (const code of codesIn(text)) codes.add(code);
      if (name === undefined) for (const lib of loaded) reached.add(key(lib, undefined));
      // A name passed on (`export { x } from './y'`) is one the module does not declare.
      const words =
        name === undefined ? imports.keys() : [name, ...(text.match(/[A-Za-z_$][\w$]*/g) ?? [])];
      for (const word of words) {
        const from = imports.get(word);
        if (from !== undefined && ownPart(from.lib) && contributesCodes(from.lib))
          reached.add(key(from.lib, from.name));
        else if (from === undefined && parts.has(word)) reached.add(key(at, word));
      }
    }
    return [...codes].sort();
  };
}

const key = (file: string, name: string | undefined): string =>
  name === undefined ? file : `${file}#${name}`;

async function readModule(root: string, path: string): Promise<ModuleText> {
  const file = Bun.file(join(root, path));
  return moduleText((await file.exists()) ? await file.text() : '', path);
}

/** `bun run <name>` where `package.json` names the script, else the path itself. */
export async function commandsByFile(root: string): Promise<ReadonlyMap<string, string>> {
  const manifest: unknown = await Bun.file(join(root, 'package.json')).json();
  const scripts =
    (manifest as { readonly scripts?: Readonly<Record<string, string>> }).scripts ?? {};
  const byFile = new Map<string, string>();
  for (const [name, line] of Object.entries(scripts)) {
    const file = /(?:^|\s)(scripts\/[a-z0-9-]+\.ts)(?:\s|$)/.exec(line)?.[1];
    // The first name wins, so `lockfile` and `lockfile:fix` document the reporting form.
    if (file !== undefined && !byFile.has(file)) byFile.set(file, `bun run ${name}`);
  }
  return byFile;
}

/**
 * The form of `command` that REPORTS. A header whose usage line offers a bare optional `[--check]`
 * is a script that WRITES without it (`schema-dumps` regenerates every tracked app's dump), and a
 * page of guards that lists the writing form hands its reader a command that edits the tree. The
 * usage line is the header's own `//   bun run …`; `[--check | --write]` and a required `--check`
 * already report by default and are left as they are.
 */
export function reportingForm(command: string, source: string): string {
  const usage = /^\/\/\s+bun run \S+(.*)$/m.exec(source)?.[1] ?? '';
  return usage.includes('[--check]') ? `${command} --check` : command;
}

/**
 * A guard is a top-level runnable script (`import.meta.main`) that emits at least one code. Tests,
 * `lib/` helpers and pure libraries are excluded by that definition, never by a list.
 */
export async function collectGuards(root: string): Promise<readonly Guard[]> {
  const commands = await commandsByFile(root);
  const codesOf = codeReader(root);
  const guards: Guard[] = [];
  for await (const name of new Bun.Glob('scripts/*.ts').scan({ cwd: root })) {
    const file = name.split('\\').join('/');
    if (file.endsWith('.test.ts') || file.includes('.fixtures.')) continue;
    const source = await Bun.file(join(root, file)).text();
    if (!source.includes('import.meta.main')) continue;
    // A guard is still defined by ITS OWN codes; the lib modules only complete its row.
    if (codesIn(source).length === 0) continue;
    const codes = await codesOf(file);
    guards.push({
      command: reportingForm(commands.get(file) ?? `bun run ${file}`, source),
      file,
      refuses: headerSentence(source) ?? '(no header comment)',
      codes,
    });
  }
  return guards.sort((a, b) => a.file.localeCompare(b.file));
}

const cell = (text: string): string => text.replaceAll('|', '\\|');

// A named helper and not a template nested inside another's `${}`: `@ultimat3/core`'s
// `maskLiterals` does not track that nesting, so every `code:` below the nested form went unseen by
// the code scanner and the gate reported this file's own codes as registered by nothing.
const codeCell = (code: string): string => `\`${code}\``;

export function renderGuardsPage(guards: readonly Guard[]): string {
  const rows = guards.map(
    (guard) =>
      `| \`${guard.command}\` | ${cell(guard.refuses)} | ${guard.codes.map(codeCell).join(' ')} |`,
  );
  return [
    '# Guards',
    '',
    'GENERATED by `bun run scripts/guards-doc.ts --write` from each script’s own header — never',
    'hand-edited; `--check` refuses drift (`X_GUARDS_DOC_DRIFT`). A guard is a runnable',
    '`scripts/*.ts` that emits at least one code; inclusion here does not prove gate membership.',
    'Most guards enforce through sibling `scripts/*.test.ts` repository assertions run by the',
    '`unit` step: discovery is in `packages/cli/src/test-select.ts`, suite ownership and execution',
    'in `packages/cli/src/verify-tests.ts`. Separately, `HOST_CHECKS` in `scripts/verify.ts` groups',
    'host checks into four families: `boundaries`, `errors`, `manifest` and `roadmap`.',
    'The codes are in',
    '[`wiki/Error-Codes.md`](../../wiki/Error-Codes.md).',
    '',
    '| Command | What its header says it refuses | Codes |',
    '|---|---|---|',
    ...rows,
    '',
  ].join('\n');
}

export async function guardsDocFindings(root: string): Promise<readonly Finding[]> {
  const guards = await collectGuards(root);
  if (guards.length === 0) {
    return [
      {
        code: 'X_GUARDS_DOC_UNSCANNED',
        cause: 'no runnable scripts/*.ts emitting a code was found, so the page would list nothing',
        fix: 'bun run scripts/guards-doc.ts --check --json   # run from the repository root',
        at: 'scripts/',
      },
    ];
  }
  const page = Bun.file(join(root, GUARDS_PAGE));
  const committed = (await page.exists()) ? await page.text() : '';
  if (committed === renderGuardsPage(guards)) return [];
  return [
    {
      code: 'X_GUARDS_DOC_DRIFT',
      cause: `${GUARDS_PAGE} does not match the headers of the ${guards.length} guards it is generated from`,
      fix: FIX,
      at: GUARDS_PAGE,
    },
  ];
}

if (import.meta.main) {
  const args = parseScriptArgs(Bun.argv.slice(2));
  const root = repoRoot();
  if (asksToWrite(args)) {
    const guards = await collectGuards(root);
    await Bun.write(join(root, GUARDS_PAGE), renderGuardsPage(guards));
    report(
      { ok: true, script: SCRIPT, summary: `${GUARDS_PAGE} written — ${guards.length} guards` },
      args.json,
    );
  }
  const findings = await guardsDocFindings(root);
  report(
    {
      ok: findings.length === 0,
      script: SCRIPT,
      summary:
        findings.length === 0 ? `${GUARDS_PAGE} matches the guard headers` : 'guards page drift',
      findings,
    },
    args.json,
  );
}
