#!/usr/bin/env bun
// Which script is for what: the ones used most, or, given a word, every script whose name or header
// says it. A code (`X_…`) finds the script that raises it. What a script does is read off its own
// header, as `docs/architecture/guards.md` is, and `--help` on any script prints that header whole.
//
//   bun run help [<word>…] [--json]

// why: host-separator paths to each script; Bun ships no path API.
import { join } from 'node:path';
import { VERIFY_STEP_NAMES } from '@ultimat3/cli';
import { commandsByFile, reportingForm } from './guards-doc';
import { parseScriptArgs } from './lib/args';
import { report } from './lib/log';
import { repoRoot } from './lib/run';
import { headerSentence, headerText } from './lib/script-usage';

interface Entry {
  readonly command: string;
  readonly does: string;
}

export const SCRIPTS: readonly Entry[] = [
  { command: 'bun run setup', does: 'fresh clone to running: bun install, env' },
  { command: 'bun run x -- <args>', does: 'run the x CLI from source against this repo' },
  {
    command: 'bun run scripts/verify.ts',
    // Projected, never restated: the count said 16 while the step list and CLAUDE.md said 17.
    does: `the gate — \`x verify\` at the repo root, all ${VERIFY_STEP_NAMES.length} steps`,
  },
  {
    command: 'bun run scripts/reference-app-gate.ts',
    does: "every tracked app's own gate: empty expectedRed tables assert every declared step",
  },
  {
    command: 'bun run scripts/reference-app-gate.ts --unpin <app>:<step>',
    does: 'retained for future pins; no tracked app currently has a pin to remove',
  },
  {
    command: 'bun run scripts/boundaries.ts',
    does: 'enforce the tier table across packages/*/src',
  },
  {
    command: 'bun run scripts/manifest.ts',
    does: 'regenerate the committed framework.manifest.json: packages, tiers, error codes',
  },
  { command: 'bun run scripts/list-workspaces.ts', does: 'the workspace table, sorted by tier' },
  {
    command: 'bun run scripts/new-package.ts <name> --tier N',
    does: 'scaffold a framework package',
  },
  { command: 'bun run scripts/release.ts --bump minor', does: 'lockstep version bump + changelog' },
  {
    command: 'bun run scripts/release.ts --check 1.3.0',
    does: 'assert every package is stamped at the version about to be published',
  },
  {
    command: 'bun run scripts/roadmap.ts',
    does: "every roadmap milestone's status marker against what is on disk",
  },
  {
    command: 'bun run scripts/trust-publishers.ts',
    does: 'the npm trusted-publisher check behind OIDC releases',
  },
  {
    command: 'bun run help <word>',
    does: 'every script whose name or header says the word, or that raises the X_ code',
  },
];

/** Every runnable script in which each of `words` is found, by the command that reports. */
export async function findScripts(
  root: string,
  words: readonly string[],
): Promise<readonly Entry[]> {
  const commands = await commandsByFile(root);
  const found: Entry[] = [];
  for (const name of new Bun.Glob('scripts/*.ts').scanSync({ cwd: root })) {
    const file = name.replaceAll('\\', '/');
    if (/\.test\.ts$|\.fixtures\./.test(file)) continue;
    const source = await Bun.file(join(root, file)).text();
    if (!/import\.meta\.main|parseScriptArgs\(Bun\.argv/.test(source)) continue;
    const said =
      `${file}\n${commands.get(file) ?? ''}\n${headerText(source).join('\n')}`.toLowerCase();
    // A code is looked for where it is raised, not only where the header speaks of it, and whole: the
    // start of one is another code's.
    const codes = new Set(source.match(/\bX_[A-Z0-9_]+/g));
    const says = (word: string): boolean =>
      word.startsWith('X_') ? codes.has(word) : said.includes(word.toLowerCase());
    if (!words.every(says)) continue;
    found.push({
      command: reportingForm(commands.get(file) ?? `bun run ${file}`, source),
      does: headerSentence(source) ?? '',
    });
  }
  return found.sort((a, b) => a.command.localeCompare(b.command));
}

// Behind `import.meta.main`, like every other script here: `report()` ends in `process.exit`, so
// a module that runs on import takes down whatever imported it — its own test included.
if (import.meta.main) {
  const args = parseScriptArgs(Bun.argv.slice(2));
  const asked = args.positionals.length > 0;
  const entries = asked ? await findScripts(repoRoot(), args.positionals) : SCRIPTS;
  const width = Math.max(0, ...entries.map((entry) => entry.command.length));

  report(
    {
      ok: true,
      script: 'help',
      summary: asked
        ? `${String(entries.length)} script(s) found; --help prints one whole`
        : 'every script takes --json, and --help prints its header; the rest by a word: bun run help <word>',
      lines: entries.map((entry) => `  ${entry.command.padEnd(width)}  ${entry.does}`),
      data: entries,
    },
    args.json,
  );
}
