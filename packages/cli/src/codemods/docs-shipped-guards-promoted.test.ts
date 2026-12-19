import { describe, expect, test } from 'bun:test';
import { names } from '../templates';
import { docsFiles } from '../templates/scaffold-docs';
import { memoryCodemodApp } from './codemod';
import { codemod, PROMOTED_GUARD_ROWS } from './docs-shipped-guards-promoted';

const SIZE =
  '| Size | one file, one job — 500 lines of reviewable logic, and split past it | x |\n';
const TABLE = `| Island mounts | m | \`island-mount-clears\` |\n${SIZE}`;
const ROWS = PROMOTED_GUARD_ROWS.join('\n');

describe('docs-shipped-guards-promoted', () => {
  test('adds the five rows above the Size row, once', async () => {
    const app = memoryCodemodApp({ 'CLAUDE.md': TABLE });
    expect((await codemod.run(app)).changed).toEqual(['CLAUDE.md']);
    expect(app.files['CLAUDE.md']).toContain(`${ROWS}\n| Size |`);
    expect((await codemod.run(app)).changed).toEqual([]);
  });

  test('a note naming a guard is no row; a row the app holds is not added twice', async () => {
    const states = PROMOTED_GUARD_ROWS[4] ?? '';
    const brief = `Note: \`internal-href\` is noisy here.\n\n${states}\n${TABLE}`;
    const app = memoryCodemodApp({ 'CLAUDE.md': brief });
    expect((await codemod.run(app)).changed).toEqual(['CLAUDE.md']);
    const four = PROMOTED_GUARD_ROWS.slice(0, 4).join('\n');
    expect(app.files['CLAUDE.md']).toBe(
      `Note: \`internal-href\` is noisy here.\n\n${states}\n| Island mounts | m | \`island-mount-clears\` |\n${four}\n${SIZE}`,
    );
  });

  test('an app that reworded the table is told the rows to add, and left alone', async () => {
    const app = memoryCodemodApp({ 'CLAUDE.md': '| Rules | mine |\n' });
    const result = await codemod.run(app);
    expect(result.changed).toEqual([]);
    expect(result.skipped[0]?.reason).toContain(PROMOTED_GUARD_ROWS[0] ?? '');
    expect(app.files['CLAUDE.md']).toBe('| Rules | mine |\n');
  });

  // The codemod brings an existing app to what `x new` writes today: the same rows, same place.
  test('the rows are the ones x new writes, above its Size row', () => {
    const brief = docsFiles(names('demo-app')).find((file) => file.path === 'CLAUDE.md')?.contents;
    expect(String(brief)).toContain(`${ROWS}\n| Size | one file, one job`);
    for (const name of ['fixture-in-image', 'image-excluded-import', 'internal-href']) {
      expect(ROWS).toContain(`\`${name}\``);
    }
    for (const name of ['dialog-light-dismiss', 'motion-reduced', 'state-colour']) {
      expect(ROWS).toContain(`\`${name}\``);
    }
  });

  test('a guard the brief already names in its own row is not named again', async () => {
    const own = '| Fixtures | tests stay out of the image | `fixture-in-image` |\n';
    const app = memoryCodemodApp({ 'CLAUDE.md': `${own}${TABLE}` });
    expect((await codemod.run(app)).changed).toEqual(['CLAUDE.md']);
    const text = app.files['CLAUDE.md'] ?? '';
    expect(text.split('`fixture-in-image`')).toHaveLength(2);
    expect(text).toContain(
      '| Image | a file the image ships imports no devDependency, test or dockerignored path; reported | `image-excluded-import` |',
    );
    expect((await codemod.run(app)).changed).toEqual([]);
  });
});
