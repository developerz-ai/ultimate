// The helm-alerts-objective codemod over values.yaml: `alerts.objective` is inserted once, where
// `x new` writes it, and never beside an objective the app already sets in words of its own.

import { describe, expect, test } from 'bun:test';
import { names } from '../templates/naming';
import { helmFiles } from '../templates/scaffold-helm';
import { memoryCodemodApp } from './codemod';
import { codemod } from './helm-alerts-objective';

const VALUES = 'docker/helm/values.yaml';
const OBJECTIVE_LINE =
  "  objective: 99.9    # percent of requests answered without a 5xx; the burn-rate rules' budget\n";

const today = String(helmFiles(names('shop')).find((file) => file.path === VALUES)?.contents);
/** Today's values as a pre-31.18 chart held them: no objective. */
const before = today.replace(OBJECTIVE_LINE, '');

const app = (values: string) =>
  memoryCodemodApp({
    'docker/helm/Chart.yaml': 'apiVersion: v2\nname: shop\nversion: 0.1.0\n',
    [VALUES]: values,
  });

const objectives = (text: string): number => text.split('\n  objective:').length - 1;

describe('unit · helm-alerts-objective values', () => {
  test('the fixture is a chart before the objective: today`s values less its one line', () => {
    expect(today).toContain(OBJECTIVE_LINE);
    expect(objectives(before)).toBe(0);
  });

  test('a chart with no objective gains exactly one, the one x new writes', async () => {
    const shop = app(before);
    const result = await codemod.run(shop);
    expect(result).toEqual({ changed: [VALUES], skipped: [] });
    const values = shop.files[VALUES] ?? '';
    expect(objectives(values)).toBe(1);
    const parsed: unknown = Bun.YAML.parse(values);
    expect(parsed).toMatchObject({ alerts: { objective: 99.9 } });
  });

  test('an objective the app sets elsewhere in alerts: is kept, never written twice', async () => {
    const rules = "# what your operator's ruleSelector matches, if it uses one\n";
    const own = before.replace(rules, `${rules}  objective: 99.5\n`);
    expect(Bun.YAML.parse(own)).toMatchObject({ alerts: { objective: 99.5 } });
    const shop = app(own);
    const result = await codemod.run(shop);
    expect(shop.files[VALUES]).toBe(own);
    expect(result).toEqual({ changed: [], skipped: [] });
  });

  test('values that do not parse are reported with the change, and left as they are', async () => {
    const broken = `${before}extra: [unclosed\n`;
    const shop = app(broken);
    const result = await codemod.run(shop);
    expect(shop.files[VALUES]).toBe(broken);
    expect(result.changed).toEqual([]);
    expect(result.skipped.map((skip) => skip.path)).toEqual([VALUES]);
    expect(result.skipped[0]?.reason).toContain('does not parse as a YAML mapping');
    expect(result.skipped[0]?.diff).toContain('+  objective: 99.9');
  });
});
