#!/usr/bin/env bun
// The pre-push typecheck, scoped to what the push touches: the projects owning the pushed files and
// every project that depends on them, built by `bun run typecheck <projects>` (`tsc -b` follows
// each one's references down). A whole-repo `tsc -b` on every push stalled every agent pushing on
// one box (#1486); CI's full typecheck stays the verdict. A root file — a tsconfig, `package.json`,
// `bun.lock` — changes what every project compiles to, so it runs the whole check, as does a push
// lefthook could name no files for.
//
//   bun run scripts/typecheck-push.ts [<pushed file>…]

import { readWorkspaceGraph, type WorkspaceNode } from '../packages/cli/src/workspace-graph';
import { writeErrorLine } from '../packages/cli/src/write-line';
import { repoRoot } from './lib/run';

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
    const node = owner(graph, path);
    const project = loose.find((dir) => path.startsWith(`${dir}/`));
    if (node !== undefined) seeds.add(node.name);
    else if (project !== undefined) looseHit.add(project);
    else if (!OUTSIDE_BUILD.test(path)) return { mode: 'full', why: `${path} is a root file` };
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
  const plan = pushTypecheck(
    await readWorkspaceGraph(root),
    referencedProjects(await Bun.file(`${root}/tsconfig.json`).json()),
    Bun.argv.slice(2),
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
  process.exit(await tsc.exited);
}
