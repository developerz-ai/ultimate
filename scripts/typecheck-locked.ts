#!/usr/bin/env bun
// `bun run typecheck`: `tsc -b` with its measured memory reserved in the machine ledger and this
// checkout's one-compiler lock held. Agents share one checkout, and two unserialised `tsc -b` runs
// write the same `.tsbuildinfo` and `dist/` and report errors that belong to neither.
//
// A referenced project whose build info records a declaration output that is missing is refused by
// name first: `tsc -b` never re-emits it and blames every file that imports it (#1408).
//
//   bun run typecheck [<tsc -b flag>…]

import { withCheckoutLock, withHeavy } from '../packages/cli/src/heavy';
import { TYPECHECK_BUILD_PEAK_MB } from '../packages/cli/src/heavy-weights';
import { handOff } from '../packages/cli/src/local-cli-handoff';
import { incompleteReferenceFindings } from '../packages/cli/src/typecheck-references';
import { writeErrorLine } from '../packages/cli/src/write-line';
import { localBin } from './lib/local-bin';
import { renderFinding } from './lib/log';
import { repoRoot } from './lib/run';

/** A full `tsc -b` from cold is minutes; a run past this has hung. */
const TSC_TIMEOUT_MS = 30 * 60_000;

/** The compiler's command line; what the caller passed goes last, as `tsc -b` once took it. */
export const typecheckArgv = (tsc: string, passed: readonly string[]): readonly string[] => [
  tsc,
  '-b',
  '--pretty',
  ...passed,
];

/**
 * Flags that ask for no repair: a forced rebuild re-emits everything, a clean deletes it, and a dry
 * run only prints the plan — refusing it would hide exactly the answer it was asked for.
 */
const TRUSTS_NOTHING = new Set(['--force', '-f', '--clean', '--dry', '-d']);

/** The rendered refusal, or `undefined` when every read declaration is where its build info says. */
export async function incompleteReferences(
  root: string,
  passed: readonly string[],
): Promise<string | undefined> {
  if (passed.some((flag) => TRUSTS_NOTHING.has(flag))) return undefined;
  const findings = await incompleteReferenceFindings(root, 'root');
  return findings.length === 0 ? undefined : findings.map((f) => renderFinding(f)).join('\n');
}

if (import.meta.main) {
  const root = repoRoot();
  const env = Bun.env;
  process.exitCode = await withHeavy(
    { label: 'typecheck', cwd: root, env, unitMb: TYPECHECK_BUILD_PEAK_MB },
    (held) =>
      // Read under the lock: no other compiler in this checkout is mid-way through a build info.
      withCheckoutLock({ name: 'typecheck', root, env }, held, async (child) => {
        const refused = await incompleteReferences(root, Bun.argv.slice(2));
        if (refused !== undefined) {
          writeErrorLine(refused);
          return 1;
        }
        return handOff(
          typecheckArgv(localBin(root, 'tsc'), Bun.argv.slice(2)),
          { ...env, ...child.env },
          {
            spawn: (command, childProcessEnv) =>
              Bun.spawn([...command], {
                cwd: root,
                env: childProcessEnv,
                stdio: ['inherit', 'inherit', 'inherit', ...child.fds],
                timeout: TSC_TIMEOUT_MS,
              }),
          },
        );
      }),
  );
}
