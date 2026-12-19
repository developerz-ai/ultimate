import { expect, test } from 'bun:test';
import { planNewApp } from '../cmd-new';
import { codemod } from './agents-md-budget-merged';
import { memoryCodemodApp } from './codemod';

test('repairs a 32.1.0 upgrade whose promoted rows exceeded the old scaffold budget', async () => {
  const brief = String(
    planNewApp({ name: 'demo-app', example: true, shape: 'saas' }).find(
      (f) => f.path === 'CLAUDE.md',
    )?.contents,
  );
  const before = brief.replace(/\| Image \|[^\n]*\n(?:\| [^\n]*\n){3}\| States \|[^\n]*\n/, '');
  expect(before).not.toBe(brief);
  const app = memoryCodemodApp({
    'CLAUDE.md': before,
    'x.verify.json': '{"agentsMdMaxBytes":13740}\n',
  });
  expect((await codemod.run(app)).skipped).toEqual([]);
  expect(app.files['CLAUDE.md']).toBe(brief);
  expect(JSON.parse(app.files['x.verify.json'] ?? '').agentsMdMaxBytes).toBe(13900);
  expect((await codemod.run(app)).changed).toEqual([]);
});

test('preserves author budgets and reports rows that do not fit', async () => {
  const app = memoryCodemodApp({
    'CLAUDE.md': '| Size | one file, one job\n',
    'x.verify.json': '{"agentsMdMaxBytes":10}\n',
  });
  expect((await codemod.run(app)).skipped.length).toBeGreaterThan(0);
  expect(JSON.parse(app.files['x.verify.json'] ?? '').agentsMdMaxBytes).toBe(10);
});
