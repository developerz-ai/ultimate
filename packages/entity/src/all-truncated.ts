// Single responsibility: refuse a `.all()` that dropped a next page — with the caller's line.
// `.all()` answers one page (`DEFAULT_PAGE_SIZE` rows unless the chain says `.limit(n)`), and a
// caller that meant "every row" would otherwise learn so only from a missing row. Since major 32 a
// refusal in every environment; 31.x logged it in development and test only.

import { EntityError } from './entity-error';
import { DEFAULT_PAGE_SIZE } from './plan';

/** This package's own directory (`src/` or `dist/`): its frames are the chain, never the caller. */
const OWN = import.meta.dir;
const FRAME = /\(?((?:file:\/\/)?(?:\/|[A-Za-z]:[\\/])[^()]*?):(\d+):(\d+)\)?\s*$/;

/**
 * The first frame outside this package: the line that called `.all()`. Read after the page's
 * `await`, so it rides Bun's async stack — a caller that awaited the chain is named; one that
 * returned the promise un-awaited leaves no frame, and the site is `undefined`.
 */
function callSite(): string | undefined {
  const holder: { stack?: string } = {};
  Error.captureStackTrace(holder, assertTruncatedAll);
  for (const line of (holder.stack ?? '').split('\n').slice(1)) {
    const match = FRAME.exec(line);
    const file = match?.[1]?.replace(/^file:\/\//, '');
    if (file === undefined || (file.startsWith(OWN) && !file.includes('.test.'))) continue;
    const cwd = `${process.cwd()}/`;
    const shown = file.startsWith(cwd) ? file.slice(cwd.length) : file;
    return `${shown}:${match?.[2]}:${match?.[3]}`;
  }
  return undefined;
}

/**
 * Called by `.all()` with the page's `nextCursor`. Silent with no next page, and when the chain said
 * `.limit(n)` — one page is what it asked for. The same in every environment: a refusal that only
 * development raised would let production answer the truncated page it exists to stop. The stack is
 * read only on the refusal, so an `.all()` that fits pays nothing.
 */
export function assertTruncatedAll(
  entity: string,
  next: string | null,
  explicitLimit: boolean,
): void {
  if (next === null || explicitLimit) return;
  const site = callSite();
  const where = site === undefined ? '' : ` at ${site}`;
  throw new EntityError({
    code: 'X_ENTITY_ALL_TRUNCATED',
    cause: `${entity}.….all()${where} matched more than its first ${DEFAULT_PAGE_SIZE} rows and the chain names no .limit(n), so it would answer one page and drop the rest — write .inBatches(1000) there to visit every row, one page per statement, or .limit(${DEFAULT_PAGE_SIZE}) to state that one page is meant`,
    fix: 'x verify --only boundaries --json   # fix this call with .inBatches(1000) or .limit(50), then use the guard to locate other unexempted calls',
  });
}
