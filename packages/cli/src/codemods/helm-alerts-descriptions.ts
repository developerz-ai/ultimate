// 31.64.0: every chart alert gains a `description` annotation — what is wrong and the first check.
// The rules template, still exactly as 31.29.0 through 31.63.x wrote it (recognised by hash), is
// replaced whole; one the app edited is reported with the diff.

import { CHART_FILE } from '../generate-chart-alerts';
import { names } from '../templates/naming';
import { helmMonitoringFiles } from '../templates/scaffold-helm-alerts';
import { chartName } from './chart-dashboard';
import type { Codemod } from './codemod';
import { mergeResults, readText } from './engine-edits';
import { RULES_FILE, replaceStock, unnamed } from './helm-alerts-deploy';

/** SHA-256 of `alert-rules.yaml` as 31.29.0–31.63.x wrote it, its chart name spelled `<APP>`. */
export const RULES_31_29_SHA256 =
  '295f3d5289c5ccb9c87f87b3dfefc05fb96ffe1fba62457731c7187d785d11f6';

const sha256 = (text: string): string => new Bun.CryptoHasher('sha256').update(text).digest('hex');

export const codemod: Codemod = {
  id: 'helm-alerts-descriptions',
  since: '31.64.0',
  summary: `${RULES_FILE} gains a description annotation on every rule`,
  async run(app) {
    const chart = chartName((await readText(app, CHART_FILE))?.text ?? '');
    if (chart === undefined) return { changed: [], skipped: [] };
    const rules = helmMonitoringFiles(names(chart)).find((one) => one.path === RULES_FILE);
    if (typeof rules?.contents !== 'string') return { changed: [], skipped: [] };
    return mergeResults([
      await replaceStock(
        app,
        RULES_FILE,
        (text) => sha256(unnamed(text, chart)) === RULES_31_29_SHA256,
        rules.contents,
        'alert rules',
        'rule descriptions',
      ),
    ]);
  },
};
