// The 31.64.0 helm-alerts-descriptions codemod: a chart's rules still as 31.29.0–31.63.x wrote them
// become today's, for whatever the chart is named; an edited one is reported and left whole.

import { describe, expect, test } from 'bun:test';
import { names } from '../templates/naming';
import { CHART_ALERTS } from '../templates/scaffold-helm-alert-rules';
import { helmMonitoringFiles } from '../templates/scaffold-helm-alerts';
import { memoryCodemodApp } from './codemod';
import { RULES_FILE, unnamed } from './helm-alerts-deploy';
import { codemod, RULES_31_29_SHA256 } from './helm-alerts-descriptions';

const CHART = 'docker/helm/Chart.yaml';
const sha256 = (text: string): string => new Bun.CryptoHasher('sha256').update(text).digest('hex');

const todayRules = (chart: string): string =>
  String(helmMonitoringFiles(names(chart)).find((file) => file.path === RULES_FILE)?.contents);

/** Today's rules without their description lines: what 31.29.0–31.63.x wrote. */
const oldRules = (chart: string): string =>
  todayRules(chart)
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('description:'))
    .join('\n');

describe('unit · codemod helm-alerts-descriptions', () => {
  test('carries 31.64.0, and the fixture is the bytes 31.63.x wrote', () => {
    expect(codemod.since).toBe('31.64.0');
    expect(sha256(unnamed(oldRules('shop'), 'shop'))).toBe(RULES_31_29_SHA256);
    expect(todayRules('shop').match(/description:/g)).toHaveLength(CHART_ALERTS.length);
  });

  test('stock rules become today`s, and a second run changes nothing', async () => {
    const app = memoryCodemodApp({
      [CHART]: 'apiVersion: v2\nname: shop\n',
      [RULES_FILE]: oldRules('shop'),
    });
    expect(await codemod.run(app)).toEqual({ changed: [RULES_FILE], skipped: [] });
    expect(app.files[RULES_FILE]).toBe(todayRules('shop'));
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });

  test('rules the app edited are reported with a diff and left whole', async () => {
    const edited = `${oldRules('shop')}# ours\n`;
    const app = memoryCodemodApp({
      [CHART]: 'apiVersion: v2\nname: shop\n',
      [RULES_FILE]: edited,
    });
    const result = await codemod.run(app);
    expect(result.changed).toEqual([]);
    expect(result.skipped.map((one) => one.path)).toEqual([RULES_FILE]);
    expect(app.files[RULES_FILE]).toBe(edited);
  });

  test('an app with no chart is left alone', async () => {
    expect(await codemod.run(memoryCodemodApp({}))).toEqual({ changed: [], skipped: [] });
  });
});
