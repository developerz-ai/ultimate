// The 33.x rows of `template-codemods-rows.ts`, split out at the file ceiling: the answer for
// each scaffold-owned template a 33.x release changes. Same shape, same rule: a codemod, or why
// no app needs one.

import type { TemplateCodemodRow } from './template-codemods-rows';

/** A new shipped guard x new gates from the start; every older app runs it report-only. */
const LEGACY_JSX_ATTRIBUTE_WHY =
  'x new now writes an "error" row for the new legacy-jsx-attribute guard into guards/shipped.json; the guard runs built in from the installed CLI in every app, report-only where no row gates it, so an existing app gets it on install, and gating it is that app\'s decision (an "error" row in its own guards/shipped.json), which x upgrade leaves alone';

/** The brief's row naming it, and the byte budget that row costs a new app's x.verify.json. */
const LEGACY_JSX_ATTRIBUTE_ROW_WHY =
  "x new's brief gains a conventions row naming the legacy-jsx-attribute guard, and its x.verify.json the agentsMdMaxBytes that row costs; an existing app's brief is its own text and its budget its own number, the guard reports without the row, and adding one is the app's edit, so x upgrade leaves both alone";

export const TEMPLATE_CODEMOD_ROWS_33: readonly TemplateCodemodRow[] = [
  ...['guards/shipped.json', 'packages/cli/src/templates/scaffold-guards.ts'].map((template) => ({
    template,
    since: '33.1.0',
    none: LEGACY_JSX_ATTRIBUTE_WHY,
  })),
  ...['AGENTS.md', 'CLAUDE.md', 'x.verify.json', 'packages/cli/src/templates/scaffold-docs.ts'].map(
    (template) => ({ template, since: '33.1.0', none: LEGACY_JSX_ATTRIBUTE_ROW_WHY }),
  ),
  {
    template: 'packages/cli/src/templates/sign-in-oidc.ts',
    since: '33.1.0',
    none: 'the generated routes mount `devIdp.authorize` directly with `{ ip: request.ctx.ip }` and no longer write `this-machine.ts`; the package refuses a LAN caller itself. An existing app keeps its `this-machine.ts` and its wrapped mount, which work as before, so x upgrade leaves them alone.',
  },
];
