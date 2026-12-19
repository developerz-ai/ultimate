// 31.18.0: the chart's alerts gain burn-rate rules against `alerts.objective`, and each role's
// memory request is what it measured idle. The rules template, still exactly the old one, is
// replaced whole; each values.yaml line moves where it stands as `x new` wrote it.

import { isJsonObject } from '@ultimat3/core';
import { YAML } from 'bun';
import { CHART_FILE, VALUES_FILE } from '../generate-chart-alerts';
import { names } from '../templates/naming';
import { helmMonitoringFiles } from '../templates/scaffold-helm-alerts';
import { chartName } from './chart-dashboard';
import type { Codemod, CodemodApp, CodemodResult } from './codemod';
import { unifiedDiff } from './engine-diff';
import type { SnippetEdit } from './engine-edits';
import { editSnippets, mergeResults, readText } from './engine-edits';
import { ALERT_RULES_31_15_LINES } from './helm-alerts-stock';

const RULES = 'docker/helm/templates/alert-rules.yaml';

const lines = (...text: readonly string[]): string => text.join('\n');

/** `alerts.objective`, inserted only where the app sets none (`values`). */
const OBJECTIVE_EDIT: SnippetEdit = {
  from: lines('alerts:', '  enabled: auto', '  runbookBase:'),
  to: lines(
    'alerts:',
    '  enabled: auto',
    "  objective: 99.9    # percent of requests answered without a 5xx; the burn-rate rules' budget",
    '  runbookBase:',
  ),
};

export const HELM_VALUES_EDITS: readonly SnippetEdit[] = [
  OBJECTIVE_EDIT,
  {
    from: lines('    port: 3000', '    resources:', '      requests: { cpu: 200m, memory: 256Mi }'),
    to: lines(
      '    port: 3000',
      '    # Requests are measured idle plus headroom, limits the ceiling: a web pod of the demo app idled',
      '    # at 73 Mi (plan 101 O6, 2026-11-11), so 128Mi; the limit is what an OOMKill reads.',
      '    resources:',
      '      requests: { cpu: 200m, memory: 128Mi }',
    ),
    optional: true,
  },
  {
    from: lines(
      '    retireSeconds: 3600',
      '    resources:',
      '      requests: { cpu: 200m, memory: 256Mi }',
    ),
    to: lines(
      '    retireSeconds: 3600',
      '    # 160Mi: ROLE=worker of the reference app idled at 138 MiB (Bun 1.4.4, 45 s, 2026-11-13).',
      '    resources:',
      '      requests: { cpu: 200m, memory: 160Mi }',
    ),
    optional: true,
  },
  {
    from: lines('    resources:', '      requests: { cpu: 50m, memory: 128Mi }'),
    to: lines(
      '    resources:',
      '      # 160Mi: ROLE=scheduler of the reference app idled at 137 MiB (Bun 1.4.4, 45 s, 2026-11-13).',
      '      requests: { cpu: 50m, memory: 160Mi }',
    ),
    optional: true,
  },
];

/**
 * Today's rules template, when the app's is still the pre-31.18 one exactly; one of the app's own
 * (neither that nor today's) is reported with the template's change as a diff.
 */
async function rules(app: CodemodApp, chart: string): Promise<CodemodResult> {
  const file = await readText(app, RULES);
  const today = helmMonitoringFiles(names(chart)).find((one) => one.path === RULES)?.contents;
  if (file === undefined || typeof today !== 'string' || file.text === today) {
    return { changed: [], skipped: [] };
  }
  const stock = ALERT_RULES_31_15_LINES.map((line) => line.replaceAll('<APP>', chart)).join('\n');
  if (file.text === stock) {
    await app.write(RULES, file.restore(today));
    return { changed: [RULES], skipped: [] };
  }
  return {
    changed: [],
    skipped: [
      {
        path: RULES,
        reason:
          "the chart holds alert rules of its own, so the burn-rate rules were not written: the diff is the template's change, to make by hand",
        diff: unifiedDiff(RULES, stock, today),
      },
    ],
  };
}

const parse = (source: string): Readonly<Record<string, unknown>> | undefined => {
  try {
    const document: unknown = YAML.parse(source);
    return isJsonObject(document) ? document : undefined;
  } catch {
    // Not YAML Helm can read either: reported by the caller, never rewritten.
    return undefined;
  }
};

/**
 * The values edits, read as YAML first: an `alerts.objective` the app already sets, in whatever
 * words or place, is kept — the template's text alone would insert a second key beside it.
 */
async function values(app: CodemodApp): Promise<CodemodResult> {
  const file = await readText(app, VALUES_FILE);
  if (file === undefined) return { changed: [], skipped: [] };
  const document = parse(file.text);
  if (document === undefined) {
    const side = (key: 'from' | 'to'): string =>
      `${HELM_VALUES_EDITS.map((edit) => edit[key]).join('\n\n')}\n`;
    return {
      changed: [],
      skipped: [
        {
          path: VALUES_FILE,
          reason:
            "it does not parse as a YAML mapping, so alerts.objective and the memory requests were not written: the diff is the template's change, to make by hand",
          diff: unifiedDiff(VALUES_FILE, side('from'), side('to')),
        },
      ],
    };
  }
  const alerts = document['alerts'];
  const owned = isJsonObject(alerts) && Object.hasOwn(alerts, 'objective');
  return editSnippets(
    app,
    VALUES_FILE,
    owned ? HELM_VALUES_EDITS.filter((edit) => edit !== OBJECTIVE_EDIT) : HELM_VALUES_EDITS,
  );
}

export const codemod: Codemod = {
  id: 'helm-alerts-objective',
  since: '31.18.0',
  summary: `${RULES} gains the burn-rate rules, ${VALUES_FILE} alerts.objective and the measured memory requests`,
  async run(app) {
    const chart = chartName((await readText(app, CHART_FILE))?.text ?? '');
    if (chart === undefined) return { changed: [], skipped: [] };
    return mergeResults([await rules(app, chart), await values(app)]);
  },
};
