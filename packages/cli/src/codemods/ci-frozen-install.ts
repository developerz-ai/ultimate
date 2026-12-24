// 33.2.0: CI installs the committed bun.lock or stops. Bun 1.5 rewrites a stale one under `CI=true`
// and exits 0, so the gate went green and the image build, frozen, was the first to refuse it.
// `bin/setup.ts` asks for it on a runner alone; ci.yml's own `bun install` steps always do. An
// install written another way, or a setup in shell, is listed.

import { stripComments } from '@ultimat3/core';
import { CI_WORKFLOW_PATH } from '../templates/github/ci.yml';
import type { Codemod, CodemodApp, CodemodResult } from './codemod';
import { mergeResults, readText } from './engine-edits';
import {
  type AstNode,
  applyEdits,
  child,
  children,
  field,
  identifier,
  isCall,
  lineAround,
  parseSource,
  walk,
} from './filtered-write-chain-ast';
import { setupScript } from './setup-script';

const NOTHING: CodemodResult = { changed: [], skipped: [] };
const SETUP = 'bin/setup.ts';
const PLAIN = "await bun('install');";
const ON_CI = "const onCi = !['', '0', 'false'].includes(process.env.CI ?? '');";
const FROZEN = "await bun('install', ...(onCi ? ['--frozen-lockfile'] : []));";

export const FROZEN_SETUP_EDIT = {
  from: `${PLAIN}\n`,
  to: `// A runner installs what is committed or stops: Bun 1.5 rewrites a stale bun.lock there and exits 0,
// and the image build, frozen too, is then the first to refuse it. On a laptop a package.json that
// moved is the work in progress, and this is the install that records it.
${ON_CI}
${FROZEN}
`,
};

/** A step that is `bun install` and nothing else, as a list item or a named step's `run:`. */
const INSTALL_STEP = /^([ \t]*(?:- )?run: bun install)[ \t]*$/gm;

/** An install in a shell line, and the words after it up to the next command. */
const INSTALL = /\bbun (?:install|i)\b([^&|;\n]*)/g;
/** What makes one leave the lockfile alone: frozen, frozen by `--production`, or not the app's. */
const HARMLESS = new Set(['--frozen-lockfile', '--production', '-p', '-g', '--global']);

/** The first line of `text` that installs this app and may rewrite its lockfile; a title is none. */
const bareInstall = (text: string): string | undefined =>
  text
    .split('\n')
    .map((line) => line.replace(/(?:^|\s)#.*$/, '').trim())
    .filter((line) => !/^(?:- )?name:/.test(line))
    .find((line) =>
      [...line.matchAll(INSTALL)].some(([, rest = '']) => {
        const words = rest.split(/["'`()\s]+/).filter((word) => word !== '');
        // A word that is no flag is a package: that install is an edit of package.json, not this one.
        return words.every((word) => word.startsWith('-') && !HARMLESS.has(word));
      }),
    );

const WHY = 'Bun 1.5 rewrites a stale bun.lock under CI=true and exits 0';

async function workflow(app: CodemodApp): Promise<CodemodResult> {
  const text = await app.read(CI_WORKFLOW_PATH);
  if (text === undefined) return NOTHING;
  const next = text.replace(INSTALL_STEP, '$1 --frozen-lockfile');
  const bare = bareInstall(next);
  const reason = `it runs ${JSON.stringify(bare)}, which is no step of its own, so it was left alone, and ${WHY}: add --frozen-lockfile to that bun install`;
  const skipped = bare === undefined ? [] : [{ path: CI_WORKFLOW_PATH, reason }];
  if (next === text) return { changed: [], skipped };
  await app.write(CI_WORKFLOW_PATH, next);
  return { changed: [CI_WORKFLOW_PATH], skipped };
}

/** A setup that is not `bin/setup.ts` has no line this can trust, so its install is only named. */
async function otherSetup(app: CodemodApp): Promise<CodemodResult> {
  const script = await setupScript(app);
  if (script === undefined || script.text.includes('--frozen-lockfile')) return NOTHING;
  const installs = /\.[cm]?[jt]s$/.test(script.path)
    ? /\bbun\(\s*['"`]install|\bbun install\b|['"]bun['"],\s*['"]install/.test(
        stripComments(script.text),
      )
    : bareInstall(script.text) !== undefined;
  if (!installs) return NOTHING;
  const reason = `bun run setup runs its bun install on a runner too, where ${WHY}: pass --frozen-lockfile to it when CI is set`;
  return { changed: [], skipped: [{ path: script.path, reason }] };
}

/** What `bun(…)` is handed when it is one literal: `install` in `bun('install')`, in any quote. */
const onlyCommand = (node: AstNode): unknown => {
  const args = isCall(node) ? children(node, 'arguments') : [];
  const [command] = args;
  if (args.length !== 1 || command === undefined) return undefined;
  return identifier(child(node, 'callee')) === 'bun' ? field(command, 'value') : undefined;
};

/**
 * The app freezes an install already, in its own words: the flag anywhere in the code (an argument,
 * a list, a shell template) or `bun('ci')`. A comment is no code, and the tree holds none.
 */
const freezes = (source: string, node: AstNode): boolean =>
  onlyCommand(node) === 'ci' ||
  ((node.type === 'StringLiteral' || node.type === 'TemplateElement') &&
    source.slice(node.start, node.end).includes('--frozen-lockfile'));

/** An install the file shells out to: a `$` template that runs one, or its words as a list. */
const shellsOut = (source: string, node: AstNode): boolean => {
  if (node.type === 'TaggedTemplateExpression') {
    const text = source.slice(node.start, node.end);
    return /^(?:Bun\.)?\$`/.test(text) && bareInstall(text.slice(text.indexOf('`'))) !== undefined;
  }
  const [command, verb] = node.type === 'ArrayExpression' ? children(node, 'elements') : [];
  if (command === undefined || verb === undefined) return false;
  return field(command, 'value') === 'bun' && field(verb, 'value') === 'install';
};

/**
 * The install as `x new` wrote it: a statement of the program itself, alone on its line at column 0.
 * The declaration this adds is no statement behind an `if`, and in a function its lines are misplaced.
 */
const standsAlone = (source: string, statement: AstNode): boolean => {
  const line = lineAround(source, statement.start);
  return source.slice(line.start, line.end) === PLAIN;
};

async function setup(app: CodemodApp): Promise<CodemodResult> {
  const text = await app.read(SETUP);
  if (text === undefined) return otherSetup(app);
  // Cheap first: only a file that names the command can call it.
  if (!/\bbun\b/.test(text) || !/\binstall\b|\bbun i\b/.test(text)) return NOTHING;
  const left = (reason: string): CodemodResult => ({
    changed: [],
    skipped: [{ path: SETUP, reason }],
  });
  const paste = `declare ${ON_CI} below its imports, and write that install, where it stands, as ${FROZEN}`;
  const ast = await parseSource(text, SETUP);
  if (ast === undefined) return left(`it does not parse, so its install was left alone: ${paste}`);
  const calls: AstNode[] = [];
  let frozen = false;
  let elsewhere = false;
  walk(ast, ({ node }) => {
    elsewhere ||= shellsOut(text, node);
    if (onlyCommand(node) === 'install') calls.push(node);
    frozen ||= freezes(text, node);
  });
  const [call, ...again] = calls;
  if (frozen || (call === undefined && !elsewhere)) return NOTHING;
  if (call === undefined) {
    return left(
      `it installs in a way this does not edit, on a runner too, where ${WHY}: pass --frozen-lockfile to that install when CI is set`,
    );
  }
  if (/\bonCi\b/.test(text)) {
    return left(
      `it binds an onCi of its own, so its install was left alone: pass '--frozen-lockfile' to bun('install') when CI is set`,
    );
  }
  if (again.length > 0) {
    return left(`it installs in ${calls.length} places, so each was left alone: ${paste}`);
  }
  const statement = children(child(ast, 'program'), 'body').find(
    (one) => one.start <= call.start && call.end <= one.end,
  );
  if (statement === undefined || !standsAlone(text, statement)) {
    return left(
      `its install is not the line ${PLAIN} standing alone at the top level, so it was left alone: ${paste}`,
    );
  }
  const { start, end } = statement;
  await app.write(SETUP, applyEdits(text, [{ start, end, text: FROZEN_SETUP_EDIT.to.trimEnd() }]));
  return { changed: [SETUP], skipped: [] };
}

export const codemod: Codemod = {
  id: 'ci-frozen-install',
  // Repaired since 33.2.0, which said nothing of what it left: an app on it runs this again.
  since: '33.3.0',
  summary: `CI installs with --frozen-lockfile: ${CI_WORKFLOW_PATH}'s bun install steps, and ${SETUP} when CI is set`,
  async run(app) {
    const bunfig = (await readText(app, 'bunfig.toml'))?.text ?? '';
    // The app freezes every install, wherever it is written.
    if (/^[ \t]*frozenLockfile[ \t]*=[ \t]*true\b/m.test(bunfig)) return NOTHING;
    return mergeResults([await setup(app), await workflow(app)]);
  },
};
