// 32.1.0: six structural guards two apps each wrote for themselves ship built in, report-only, so
// the brief names each beside its rule — five rows above the Size row, in CLAUDE.md or AGENTS.md,
// within the byte budget; otherwise reported as skipped with the rows to add by hand.

import { editAgentsDocRow } from './agents-doc-row';
import type { Codemod, CodemodApp, CodemodResult } from './codemod';

const NEXT_ROW = '| Size | one file, one job';

/**
 * The rows as `x new` writes them (`templates/scaffold-docs.ts`; the test holds the two equal).
 * Terse on purpose: a shaped app's brief sits within bytes of `AGENTS_MD_MAX_BYTES`.
 */
export const PROMOTED_GUARD_ROWS: readonly string[] = [
  '| Image | a file the image ships imports no devDependency, test or dockerignored path; reported | `fixture-in-image`, `image-excluded-import` |',
  '| Links | a literal internal link names a route in `x.manifest.json`; reported | `internal-href` |',
  '| Dialogs | a raw `<dialog>` takes `closedby="any"` (or is `<Dialog>`), its box unpadded; reported | `dialog-light-dismiss` |',
  '| Reduced motion | a moved box, scroll timeline or `@view-transition` sits in `prefers-reduced-motion: no-preference`; reported | `motion-reduced` |',
  '| States | a state that repaints the background restates `color`; reported | `state-colour` |',
];

/** The guards a row names, from its last column: `fixture-in-image`, `image-excluded-import`. */
const guardsOf = (row: string): readonly string[] =>
  [...(row.split('|').at(-2) ?? '').matchAll(/`([\w-]+)`/g)].map((found) => found[1] ?? '');

/**
 * A guard is in the brief when a table line names it — in the app's words or the template's, its
 * own row or a shared one. A note elsewhere mentioning `internal-href` is no row.
 */
const namedInTable = (text: string, name: string): boolean =>
  text.split('\n').some((line) => line.trimStart().startsWith('|') && line.includes(`\`${name}\``));

/** The row naming only the guards no brief names yet; `undefined` when every one is named. */
function rowFor(row: string, briefs: readonly string[]): string | undefined {
  const names = guardsOf(row);
  const absent = names.filter((name) => !briefs.some((text) => namedInTable(text, name)));
  if (absent.length === 0) return undefined;
  if (absent.length === names.length) return row;
  const cells = row.split('|');
  cells[cells.length - 2] = ` ${absent.map((name) => `\`${name}\``).join(', ')} `;
  return cells.join('|');
}

async function run(app: CodemodApp): Promise<CodemodResult> {
  const briefs: string[] = [];
  for (const path of ['CLAUDE.md', 'AGENTS.md']) {
    const text = await app.read(path);
    if (text !== undefined) briefs.push(text);
  }
  const missing = PROMOTED_GUARD_ROWS.flatMap((row) => rowFor(row, briefs) ?? []);
  const rows = missing.join('\n');
  return editAgentsDocRow(app, {
    from: NEXT_ROW,
    to: `${rows}\n${NEXT_ROW}`,
    row: rows,
    said: () => missing.length === 0,
    missing: `no "${NEXT_ROW}" row to place them above in CLAUDE.md or AGENTS.md`,
  });
}

export const codemod: Codemod = {
  id: 'docs-shipped-guards-promoted',
  since: '32.1.0',
  summary: "the brief's table names the six promoted guards: image, links, dialogs, motion, states",
  run,
};
