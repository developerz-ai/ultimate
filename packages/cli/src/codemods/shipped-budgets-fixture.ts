// The budget blocks 32.0.0 to 33.2.0 wrote: what the budget codemods meet in an app nobody edited.
// Verbatim, but for `OFFLINE_33_2`, which is today's block less what came after it. The codemod
// knows each by its hash, so a letter wrong here, or changed in the block it is cut from, is a red test.

import { OFFLINE_BUDGET } from '../templates/shapes/offline';

const DASHBOARD = `  // Only the toggle island hydrates; the tiles, the chart and the table are server markup. The
  // island measured 34.0kb minified under Bun 1.4.0 (37.0kb under 1.4.2, which honours
  // \`sideEffects\` and keeps core's declared modules) — solid-js is 15.1kb of it, the catalog's
  // toggle, provider, the ui runtime they share and the error registry are the rest. It was
  // 60.9kb before the framework stopped shipping solid-js twice and the i18n catalog with it
  // (issue #490), which is what put this at 64kb; 60kb is the figure the scaffold budgets held
  // before that, kept rather than tightened so a Bun patch cannot red a first \`bun run verify\`.`;

export const DASHBOARD_33_1 = `${DASHBOARD}
  budget: { js: '60kb' },`;

/** The dashboard shape's, whose edit moved the figure alone. */
export const DASHBOARD_MOTION_33_1 = `${DASHBOARD}
  budget: { js: '78kb' },`;

export const RESOURCE_33_1 = `  // measured: 90,797 B (\`x build --target static\`, Bun 1.4.4) — the form island and the
  // \`visible\` runtime. why: the form is Solid, @ultimat3/ui's Form/Input/Button and the transport.
  // A raise states its own measured bytes and why here, in the same diff (\`X_BUDGET_EXCEEDED\`).
  budget: { js: '92kb' },`;

/** The offline shape's as 33.2.0 wrote it: today's block less the raise 33.3.0 added. */
export const OFFLINE_33_2 = OFFLINE_BUDGET.replace(
  / {2}\/\/ raised 188kb [\s\S]*?(?= {2}budget:)/,
  '',
).replace(/js: '\d+kb'/, "js: '188kb'");
