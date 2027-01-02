#!/usr/bin/env bun
// `bun run typecheck`: `tsc -b` with its measured memory reserved in the machine ledger and this
// checkout's one-compiler lock held. Agents share one checkout, and two unserialised `tsc -b` runs
// write the same `.tsbuildinfo` and `dist/` and report errors that belong to neither.
//
// tsc's output streams through as it always did and is kept: a red run's TS6305 lines — a referenced
// project's build info records a declaration that is gone, and `tsc -b` blames every file that
// imports it — are then named as that project's rebuild, on stderr (#1408).
//
//   bun run typecheck [<tsc -b flag>…]

import { withCheckoutLock, withHeavy } from '../packages/cli/src/heavy';
import { TSC_BUILDERS, TYPECHECK_BUILD_PEAK_MB } from '../packages/cli/src/heavy-weights';
import { handOff } from '../packages/cli/src/local-cli-handoff';
import { onThisInstall } from '../packages/cli/src/typecheck-install';
import { incompleteReferenceFindings } from '../packages/cli/src/typecheck-references';
import { writeErrorLine } from '../packages/cli/src/write-line';
import { localBin } from './lib/local-bin';
import { renderFinding, writeFully } from './lib/log';
import { repoRoot } from './lib/run';

/** A full `tsc -b` from cold is minutes; a run past this has hung. */
const TSC_TIMEOUT_MS = 30 * 60_000;

/** The compiler's command line; what the caller passed goes last, as `tsc -b` once took it. */
export const typecheckArgv = (tsc: string, passed: readonly string[]): readonly string[] => [
  tsc,
  '-b',
  // A whole program per concurrent builder: bounded to its measured peak unless the caller names one.
  ...(passed.includes('--builders') ? [] : ['--builders', String(TSC_BUILDERS)]),
  '--pretty',
  ...passed,
];

/** One `X_TYPECHECK_REFERENCE_INCOMPLETE` per project tsc's TS6305 lines trace to, rendered. */
export async function referenceRefusal(root: string, output: string): Promise<string | undefined> {
  const findings = await incompleteReferenceFindings(root, output, 'root');
  return findings.length === 0 ? undefined : findings.map((f) => renderFinding(f)).join('\n');
}

/** Every chunk of `stream` handed to `write` as it arrives, and the whole of it as text at the end. */
export async function tee(
  stream: ReadableStream<Uint8Array>,
  write: (bytes: Uint8Array) => void,
): Promise<string> {
  const decoder = new TextDecoder();
  let text = '';
  for await (const chunk of stream) {
    write(chunk);
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

if (import.meta.main) {
  const root = repoRoot();
  const env = Bun.env;
  process.exitCode = await withHeavy(
    { label: 'typecheck', cwd: root, env, unitMb: TYPECHECK_BUILD_PEAK_MB },
    (held) =>
      // Read under the lock: the build infos a TS6305 names are this run's, not another's half-written.
      withCheckoutLock({ name: 'typecheck', root, env }, held, async (child) => {
        let printed: Promise<string> = Promise.resolve('');
        const code = await onThisInstall(root, () =>
          handOff(
            typecheckArgv(localBin(root, 'tsc'), Bun.argv.slice(2)),
            { ...env, ...child.env },
            {
              spawn: (command, childProcessEnv) => {
                const tsc = Bun.spawn([...command], {
                  cwd: root,
                  env: childProcessEnv,
                  stdio: ['inherit', 'pipe', 'inherit', ...child.fds],
                  timeout: TSC_TIMEOUT_MS,
                });
                printed = tee(tsc.stdout, (bytes) => writeFully(bytes));
                return tsc;
              },
            },
          ),
        );
        const output = await printed;
        const refused = code === 0 ? undefined : await referenceRefusal(root, output);
        if (refused !== undefined) writeErrorLine(refused);
        return code;
      }),
  );
}
