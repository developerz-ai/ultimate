import { describe, expect, test } from 'bun:test';
import { names } from '../templates';
import { docsFiles } from '../templates/scaffold-docs';
import { AGENTS_MD_BUDGET_32_1, codemod } from './agents-md-budget-promoted';
import { memoryCodemodApp } from './codemod';
import { codemod as promotedRows } from './docs-shipped-guards-promoted';

const FLOOR = 'x.verify.json';
const budgetOf = (app: { readonly files: Record<string, string> }): unknown =>
  JSON.parse(app.files[FLOOR] ?? '').agentsMdMaxBytes;

describe('unit · agents-md-budget-promoted codemod', () => {
  test("31.53.0's figure and the default both rise to this hop's, and a second run changes nothing", async () => {
    for (const held of ['"agentsMdMaxBytes":13120', '"agentsMdMaxBytes":12000', '"steps":[]']) {
      const app = memoryCodemodApp({ [FLOOR]: `{${held}}\n` });
      expect(await codemod.run(app)).toEqual({ changed: [FLOOR], skipped: [] });
      expect(budgetOf(app)).toBe(13_740);
      expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
    }
  });

  test("a budget the author chose, above or below, is the author's", async () => {
    for (const held of ['{"agentsMdMaxBytes":20000}\n', '{"agentsMdMaxBytes":10000}\n']) {
      const app = memoryCodemodApp({ [FLOOR]: held });
      expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
      expect(app.files[FLOOR]).toBe(held);
    }
  });

  test('no floor file is nothing to do; an unparseable one is reported', async () => {
    expect(await codemod.run(memoryCodemodApp({}))).toEqual({ changed: [], skipped: [] });
    const broken = memoryCodemodApp({ [FLOOR]: '{' });
    expect((await codemod.run(broken)).skipped[0]?.path).toBe(FLOOR);
  });

  // Why the hop exists: at 31.53.0's budget, the promoted rows do not fit a scaffolded brief.
  test("the brief x new wrote before the promoted rows takes them only at this hop's budget", async () => {
    const brief = String(
      docsFiles(names('demo-app')).find((file) => file.path === 'CLAUDE.md')?.contents,
    );
    const before = brief.replace(/\| Image \|[^\n]*\n(?:\| [^\n]*\n){3}\| States \|[^\n]*\n/, '');
    expect(before.length).toBeLessThan(brief.length);
    const tight = memoryCodemodApp({
      'CLAUDE.md': before,
      [FLOOR]: '{"agentsMdMaxBytes":13120}\n',
    });
    expect((await promotedRows.run(tight)).changed).toEqual([]);
    const lifted = memoryCodemodApp({
      'CLAUDE.md': before,
      [FLOOR]: '{"agentsMdMaxBytes":13120}\n',
    });
    await codemod.run(lifted);
    expect((await promotedRows.run(lifted)).changed).toEqual(['CLAUDE.md']);
    expect(lifted.files['CLAUDE.md']).toBe(brief);
    expect(AGENTS_MD_BUDGET_32_1).toBe(13_740);
  });
});
