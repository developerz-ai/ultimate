// The dev lock for the second an `x dev` takes to load its first child: the supervisor claims it
// and the child takes it over (`claimOrClearStale`), as it does between two children. Until then
// nothing named a starting `x dev`, so `x stop` answered that none runs and the server came up.

import { requireAppRoot } from './app-root';
import { devSpec } from './cmd-dev-spec';
import { devHostFor } from './dev-host';
import { claimDevLock } from './dev-lock';
import { devPortFor } from './dev-port';
import { parseArgs } from './parse';
import { resolveServices } from './runtime-bindings';

export interface AheadInput {
  /** As the first child gets it: the port of `--port 0` is picked by then. */
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
}

export interface AheadClaim {
  readonly stateDir: string;
  /** A lock a hard kill left was in the way: the child finds a live one and cannot say so. */
  readonly clearedStale: boolean;
}

/**
 * Claim the checkout for this process, or answer `undefined` and claim nothing. Nothing is refused
 * here: another `x dev` that has the checkout, a directory that is no app, a `.x` that cannot be
 * written are each met again by the child, whose refusal is the one the reader gets.
 */
export async function claimAhead(input: AheadInput): Promise<AheadClaim | undefined> {
  try {
    const args = parseArgs(input.argv, [devSpec]);
    const { stateDir } = resolveServices(requireAppRoot('dev', input.cwd).dir, input.env);
    const { clearedStale } = await claimDevLock({
      stateDir,
      port: devPortFor(args, input.env),
      hostname: devHostFor(args),
    });
    return { stateDir, clearedStale };
  } catch {
    return undefined;
  }
}
