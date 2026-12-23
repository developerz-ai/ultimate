// 33.2.0: CI installs the committed bun.lock or stops. Bun 1.5 rewrites a stale one under `CI=true`
// and exits 0, so the gate went green and the image build, frozen, was the first to refuse it.
// `bin/setup.ts` asks for it on a runner alone; ci.yml's own `bun install` steps always do.

import { CI_WORKFLOW_PATH } from '../templates/github/ci.yml';
import type { Codemod, CodemodApp, CodemodResult } from './codemod';
import { mergeResults } from './engine-edits';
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

async function workflow(app: CodemodApp): Promise<CodemodResult> {
  const text = await app.read(CI_WORKFLOW_PATH);
  const next = text?.replace(INSTALL_STEP, '$1 --frozen-lockfile');
  if (next === undefined || next === text) return NOTHING;
  await app.write(CI_WORKFLOW_PATH, next);
  return { changed: [CI_WORKFLOW_PATH], skipped: [] };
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
  // Cheap first: only a file that names the command can call it.
  if (text === undefined || !/\bbun\(\s*['"`]install/.test(text)) return NOTHING;
  const left = (reason: string): CodemodResult => ({
    changed: [],
    skipped: [{ path: SETUP, reason }],
  });
  const paste = `declare ${ON_CI} below its imports, and write that install, where it stands, as ${FROZEN}`;
  const ast = await parseSource(text, SETUP);
  if (ast === undefined) return left(`it does not parse, so its install was left alone: ${paste}`);
  const calls: AstNode[] = [];
  let frozen = false;
  walk(ast, ({ node }) => {
    if (onlyCommand(node) === 'install') calls.push(node);
    frozen ||= freezes(text, node);
  });
  const [call, ...again] = calls;
  if (call === undefined || frozen) return NOTHING;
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
  since: '33.2.0',
  summary: `CI installs with --frozen-lockfile: ${CI_WORKFLOW_PATH}'s bun install steps, and ${SETUP} when CI is set`,
  run: async (app) => mergeResults([await setup(app), await workflow(app)]),
};
