#!/usr/bin/env bun
// The pre-push typecheck, scoped to what the push touches: the projects owning the pushed files and
// every project that depends on them, built by `bun run typecheck <projects>` (`tsc -b` follows
// each one's references down). A whole-repo `tsc -b` on every push stalled every agent pushing on
// one box (#1486); CI's full typecheck stays the verdict. A root file — a tsconfig, `package.json`,
// `bun.lock` — changes what every project compiles to, so it runs the whole check, as does a push
// lefthook could name no files for.
//
//   bun run scripts/typecheck-push.ts              # as the pre-push hook: git's push lines on stdin
//   bun run scripts/typecheck-push.ts <file>…      # by hand: these files

import { readWorkspaceGraph, type WorkspaceNode } from '../packages/cli/src/workspace-graph';
import { writeErrorLine } from '../packages/cli/src/write-line';
import { repoRoot, run } from './lib/run';

/** `typecheck-locked.ts`'s own bound on a cold `tsc -b`, and a minute for its lock and ledger. */
const PUSH_TYPECHECK_TIMEOUT_MS = 31 * 60_000;

/** Paths no `tsc -b` project reads: prose, CI, hook and agent config, changelog notes. */
const OUTSIDE_BUILD = /^(?:docs|wiki|\.github|\.claude|\.changes)\/|^lefthook\.yml$|\.md$/;

export type PushTypecheck =
  | { readonly mode: 'full'; readonly why: string }
  | { readonly mode: 'none' }
  | { readonly mode: 'scoped'; readonly projects: readonly string[] };

const owner = (graph: readonly WorkspaceNode[], path: string): WorkspaceNode | undefined =>
  [...graph]
    .sort((a, b) => b.dir.length - a.dir.length)
    .find((node) => path === node.dir || path.startsWith(`${node.dir}/`));

/** `seeds` and every workspace that depends on one of them, however many edges away. */
function withDependents(graph: readonly WorkspaceNode[], seeds: ReadonlySet<string>): Set<string> {
  const reached = new Set(seeds);
  for (let grew = true; grew; ) {
    grew = false;
    for (const node of graph) {
      if (reached.has(node.name) || !node.dependencies.some((dep) => reached.has(dep))) continue;
      reached.add(node.name);
      grew = true;
    }
  }
  return reached;
}

/**
 * Pure: the workspace graph, the root `tsconfig.json`'s referenced project directories and the
 * pushed files in, what to typecheck out. A workspace the root build does not reference is built
 * by the referenced project it sits in, and dropped when it sits in none. A referenced project that
 * is no workspace (`scripts/`) declares no dependency: it is built when a file of its own is
 * pushed. It references every package, so building it for any package change would be the whole
 * build again; a package change that breaks a script is CI's full typecheck to catch.
 */
export function pushTypecheck(
  graph: readonly WorkspaceNode[],
  referenced: readonly string[],
  files: readonly string[],
): PushTypecheck {
  if (files.length === 0) return { mode: 'full', why: 'the push named no files' };
  const loose = referenced.filter((dir) => !graph.some((node) => node.dir === dir));
  const seeds = new Set<string>();
  const looseHit = new Set<string>();
  for (const path of files) {
    // Prose and config first: a workspace's README is still no source of its project.
    if (OUTSIDE_BUILD.test(path)) continue;
    const node = owner(graph, path);
    const project = loose.find((dir) => path.startsWith(`${dir}/`));
    if (node !== undefined) seeds.add(node.name);
    else if (project !== undefined) looseHit.add(project);
    else return { mode: 'full', why: `${path} is a root file` };
  }
  const reached = withDependents(graph, seeds);
  // A nested workspace (an app's `apps/web`) is built by the referenced project it sits in.
  const projectOf = (dir: string): string | undefined =>
    referenced
      .filter((one) => dir === one || dir.startsWith(`${one}/`))
      .sort((x, y) => y.length - x.length)[0];
  const built = [
    ...new Set(
      graph.flatMap((node) => {
        const project = reached.has(node.name) ? projectOf(node.dir) : undefined;
        return project === undefined ? [] : [project];
      }),
    ),
  ];
  const projects = [...built, ...looseHit].sort();
  return projects.length === 0 ? { mode: 'none' } : { mode: 'scoped', projects };
}

/** A tsconfig's text as tsc reads it: comments and trailing commas allowed; unreadable is none. */
export function readTsconfig(text: string): unknown {
  try {
    return Bun.JSONC.parse(text);
  } catch {
    return undefined;
  }
}

/** All-zero: the remote side of a pre-push line for a branch the remote does not have yet. */
const NO_COMMIT = /^0+$/;

/** How a git command is run here: argv in, its output and whether it succeeded out. */
export type Git = (
  argv: readonly string[],
) => Promise<{ readonly ok: boolean; readonly output: string }>;

/**
 * The files a push carries, from the lines git hands a pre-push hook on stdin
 * (`<local ref> <local sha> <remote ref> <remote sha>`): each pushed tip diffed against its merge
 * base with `origin/main` — the branch's own change, whatever the remote held before. Diffed
 * against the remote's old tip, a branch rebased onto main carried every file main changed since
 * as its own. The remote tip is the base only when no merge base can be read. A deletion carries
 * nothing. `undefined` when no diff can be read: the caller then builds all.
 */
export async function pushedFiles(stdin: string, git: Git): Promise<readonly string[] | undefined> {
  const files = new Set<string>();
  for (const line of stdin.split('\n')) {
    const [, local, , remote] = line.trim().split(/\s+/);
    if (local === undefined || remote === undefined || NO_COMMIT.test(local)) continue;
    const merge = await git(['git', 'merge-base', local, 'origin/main']);
    const base = merge.ok ? merge.output.trim() : NO_COMMIT.test(remote) ? undefined : remote;
    if (base === undefined) return undefined;
    const diff = await git(['git', 'diff', '--name-only', '--no-renames', base, local]);
    if (!diff.ok) return undefined;
    for (const path of diff.output.split('\n')) if (path.trim() !== '') files.add(path.trim());
  }
  return [...files];
}

/** A source file whose uncommitted state tsc would read in place of the pushed one. */
const TYPED_SOURCE = /\.(?:[cm]?ts|tsx|json)$/;

/**
 * Why the typecheck cannot speak for this push, or `undefined` when it can. It reads the working
 * tree, so each pushed tip — a tag peeled to its commit — must be the checked-out commit, and no
 * source file may differ from it, staged, unstaged or untracked. A deletion carries no tip.
 */
export async function pushRefusal(stdin: string, git: Git): Promise<string | undefined> {
  const lines = stdin.split('\n').flatMap((line) => {
    const [ref, local] = line.trim().split(/\s+/);
    return ref === undefined || local === undefined || NO_COMMIT.test(local)
      ? []
      : [{ ref, local }];
  });
  if (lines.length === 0) return undefined;
  const head = await git(['git', 'rev-parse', 'HEAD']);
  const foreign: string[] = [];
  for (const { ref, local } of lines) {
    const peeled = await git(['git', 'rev-parse', '--verify', '--quiet', `${local}^{commit}`]);
    if (!head.ok || !peeled.ok || peeled.output.trim() !== head.output.trim()) foreign.push(ref);
  }
  if (foreign.length > 0) {
    return `${foreign.join(', ')} is not the checked-out commit, and the typecheck reads this checkout. Check it out, then push from there.`;
  }
  const status = await git(['git', 'status', '--porcelain', '-z', '--untracked-files=all']);
  const dirty = status.output
    .split('\0')
    .map((entry) => entry.slice(3))
    .filter((path) => TYPED_SOURCE.test(path));
  if (!status.ok || dirty.length > 0) {
    return `${dirty.slice(0, 3).join(', ') || 'the working tree'} differs from the pushed commit, and the typecheck reads the working tree. Commit or set the change aside, then push.`;
  }
  return undefined;
}

/**
 * The hook's exit once tsc has finished. A source file saved while tsc ran could have been read in
 * place of the pushed one, so the checkout is asked again: a green build over a tree that no longer
 * matches the pushed commit is refused, never passed.
 */
export async function afterBuild(
  code: number,
  stdin: string,
  git: Git,
): Promise<{ readonly code: number; readonly refused?: string }> {
  if (code !== 0) return { code };
  const refused = await pushRefusal(stdin, git);
  return refused === undefined ? { code } : { code: 1, refused: `after the typecheck, ${refused}` };
}

/** The project directories the root `tsconfig.json` references, `./` dropped. */
export function referencedProjects(tsconfig: unknown): readonly string[] {
  if (typeof tsconfig !== 'object' || tsconfig === null) return [];
  const references: unknown = Reflect.get(tsconfig, 'references');
  if (!Array.isArray(references)) return [];
  return references.flatMap((entry: unknown) => {
    const path: unknown =
      typeof entry === 'object' && entry !== null ? Reflect.get(entry, 'path') : undefined;
    return typeof path === 'string' ? [path.replace(/^\.\//, '').replace(/\/$/, '')] : [];
  });
}

if (import.meta.main) {
  const root = repoRoot();
  // lefthook hands git's pre-push lines on stdin (`use_stdin`): never a `{push_files}` argument,
  // which lefthook drops the whole command for when it is empty — a push with no named file.
  const named = Bun.argv.slice(2);
  // A terminal is a person, not git: with nothing named and nothing piped, the whole build.
  const stdin =
    named.length > 0 || process.stdin.isTTY ? '' : await new Response(Bun.stdin.stream()).text();
  const git: Git = (argv) => run(argv, { cwd: root });
  const refused = await pushRefusal(stdin, git);
  if (refused !== undefined) {
    writeErrorLine(`typecheck-push: ${refused}`);
    process.exit(1);
  }
  const files = named.length > 0 ? named : await pushedFiles(stdin, git);
  const plan = pushTypecheck(
    await readWorkspaceGraph(root),
    referencedProjects(readTsconfig(await Bun.file(`${root}/tsconfig.json`).text())),
    files ?? [],
  );
  if (plan.mode === 'none') {
    writeErrorLine('typecheck-push: no tsc project reads the pushed files; CI runs the full check');
    process.exit(0);
  }
  writeErrorLine(
    plan.mode === 'full'
      ? `typecheck-push: the whole repository (${plan.why})`
      : `typecheck-push: ${plan.projects.join(', ')} and what they reference; CI runs the full check`,
  );
  const tsc = Bun.spawn(
    ['bun', 'run', 'scripts/typecheck-locked.ts', ...(plan.mode === 'full' ? [] : plan.projects)],
    { cwd: root, stdio: ['inherit', 'inherit', 'inherit'], timeout: PUSH_TYPECHECK_TIMEOUT_MS },
  );
  const verdict = await afterBuild(await tsc.exited, stdin, git);
  if (verdict.refused !== undefined) writeErrorLine(`typecheck-push: ${verdict.refused}`);
  process.exit(verdict.code);
}
