// Scaffold upgrade records assigned to 31.64 before the Solid 2 release.
import type { TemplateCodemodRow } from './template-codemods-rows';

export const TEMPLATE_CODEMOD_ROWS_31_64: readonly TemplateCodemodRow[] = [
  ...[
    'docker/helm/templates/alert-rules.yaml',
    'packages/cli/src/templates/scaffold-helm-alerts.ts',
    'packages/cli/src/templates/scaffold-helm-alert-rules.ts',
    'packages/cli/src/templates/scaffold-helm-alert-deploy.ts',
  ].map((template) => ({ template, since: '31.64.0', codemod: 'helm-alerts-descriptions' })),
  {
    template: 'package.json',
    since: '31.64.0',
    none: 'the root `solid-js` pin moves to 1.9.20, what x new writes; an existing app retains its installed versions, and its own dependency ranges are its to set, so x upgrade leaves it alone',
  },
  {
    template: 'packages/cli/src/templates/scaffold-repo.ts',
    since: '31.64.0',
    none: 'x new now writes the solid-js 1.9.20 pin; an existing app keeps its own pins, so x upgrade leaves the app files alone',
  },
];
