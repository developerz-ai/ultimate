// 32.1.0: six structural guards two apps each wrote for themselves ship built in, report-only, so
// the brief names each beside its rule — five rows above the Size row, in CLAUDE.md or AGENTS.md,
// within the byte budget; otherwise reported as skipped with the rows to add by hand.

import { editAgentsDocRow } from './agents-doc-row';
import type { Codemod } from './codemod';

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

const ROWS = PROMOTED_GUARD_ROWS.join('\n');

export const codemod: Codemod = {
  id: 'docs-shipped-guards-promoted',
  since: '32.1.0',
  summary: "the brief's table names the six promoted guards: image, links, dialogs, motion, states",
  run: (app) =>
    editAgentsDocRow(app, {
      from: NEXT_ROW,
      to: `${ROWS}\n${NEXT_ROW}`,
      row: ROWS,
      said: (text) => text.includes('`internal-href`'),
      missing: `no "${NEXT_ROW}" row to place them above in CLAUDE.md or AGENTS.md`,
    }),
};
