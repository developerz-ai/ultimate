import { describe, expect, test } from 'bun:test';
import { names } from '../templates';
import { docsFiles, SCAFFOLD_AGENTS_MD_MAX_BYTES } from '../templates/scaffold-docs';
import { memoryCodemodApp } from './codemod';
import { codemod, PROMOTED_GUARD_ROWS } from './docs-shipped-guards-promoted';

const HEADER = '| Rule | Detail | Refused by |\n|---|---|---|\n';
const SIZE =
  '| Size | one file, one job — 500 lines of reviewable logic, and split past it | `X_FILE_TOO_LONG` |\n';
const TABLE = `${HEADER}| Island mounts | m | \`island-mount-clears\` |\n${SIZE}`;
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
    // The app's row stands in its table: a pipe line outside one is prose, as GFM reads it.
    const island = `${HEADER}| Island mounts | m | \`island-mount-clears\` |\n${states}\n`;
    const brief = `Note: \`internal-href\` is noisy here.\n\n${island}${SIZE}`;
    const app = memoryCodemodApp({ 'CLAUDE.md': brief });
    expect((await codemod.run(app)).changed).toEqual(['CLAUDE.md']);
    const four = PROMOTED_GUARD_ROWS.slice(0, 4).join('\n');
    expect(app.files['CLAUDE.md']).toBe(
      `Note: \`internal-href\` is noisy here.\n\n${island}${four}\n${SIZE}`,
    );
  });

  test('an app with no conventions table is told the rows to add, and left alone', async () => {
    const app = memoryCodemodApp({ 'CLAUDE.md': '| Rules | mine |\n|---|---|\n| a | b |\n' });
    const result = await codemod.run(app);
    expect(result.changed).toEqual([]);
    expect(result.skipped[0]?.reason).toContain('Refused by');
    expect(result.skipped[0]?.reason).toContain(PROMOTED_GUARD_ROWS[0] ?? '');
    expect(app.files['CLAUDE.md']).toBe('| Rules | mine |\n|---|---|\n| a | b |\n');
  });

  // The shapes the apps' briefs hold after rewriting them (sweep 3, item 4): the Size row reworded,
  // or gone, while the conventions table stays.
  test('a reworded Size row (capital O, a semicolon) still anchors the rows above it', async () => {
    const size = '| Size | One file, one job; 500 lines | `X_FILE_TOO_LONG` |\n';
    const brief = `# App\n\n| Rule | Convention | Refused by |\n|---|---|---|\n| Colour | tokens | \`raw-colour\` |\n${size}`;
    const app = memoryCodemodApp({ 'CLAUDE.md': brief });
    expect((await codemod.run(app)).changed).toEqual(['CLAUDE.md']);
    expect(app.files['CLAUDE.md']).toBe(brief.replace(size, `${ROWS}\n${size}`));
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });

  test('the X_FILE_TOO_LONG row in other words entirely (`SOLID`) is the anchor', async () => {
    const solid = '| SOLID | one responsibility per file, 400 lines | `X_FILE_TOO_LONG` |\n';
    const brief = `${HEADER}| Colour | tokens | \`raw-colour\` |\n${solid}`;
    const app = memoryCodemodApp({ 'CLAUDE.md': brief });
    expect((await codemod.run(app)).changed).toEqual(['CLAUDE.md']);
    expect(app.files['CLAUDE.md']).toBe(brief.replace(solid, `${ROWS}\n${solid}`));
  });

  test('a conventions table with no X_FILE_TOO_LONG row takes the rows after its last', async () => {
    const brief = `${HEADER}| Colour | tokens | \`raw-colour\` |\n| Time | UTC | \`unzoned-date\` |\n\nMore.\n`;
    const app = memoryCodemodApp({ 'CLAUDE.md': brief });
    expect((await codemod.run(app)).changed).toEqual(['CLAUDE.md']);
    expect(app.files['CLAUDE.md']).toBe(
      `${HEADER}| Colour | tokens | \`raw-colour\` |\n| Time | UTC | \`unzoned-date\` |\n${ROWS}\n\nMore.\n`,
    );
  });

  test('a CRLF brief is placed too, and stays CRLF', async () => {
    const size = '| Size | One file, one job; 500 lines | `X_FILE_TOO_LONG` |\n';
    const brief = `${HEADER}${size}`;
    const app = memoryCodemodApp({ 'CLAUDE.md': brief.replaceAll('\n', '\r\n') });
    expect((await codemod.run(app)).changed).toEqual(['CLAUDE.md']);
    expect(app.files['CLAUDE.md']).toBe(
      brief.replace(size, `${ROWS}\n${size}`).replaceAll('\n', '\r\n'),
    );
  });

  test('a 2-column `| Rule | Refused by |` table takes no 3-column row: skipped', async () => {
    const brief = '| Rule | Refused by |\n|---|---|\n| Size: 500 lines | `X_FILE_TOO_LONG` |\n';
    const app = memoryCodemodApp({ 'CLAUDE.md': brief });
    const result = await codemod.run(app);
    expect(result.changed).toEqual([]);
    expect(result.skipped.map((skip) => skip.path)).toEqual(['CLAUDE.md']);
    expect(result.skipped[0]?.reason).toContain(PROMOTED_GUARD_ROWS[4] ?? '');
    expect(app.files['CLAUDE.md']).toBe(brief);
  });

  test('the brief x new writes today, less the rows, gains them back where x new puts them', async () => {
    const today = String(
      docsFiles(names('demo-app')).find((file) => file.path === 'CLAUDE.md')?.contents,
    );
    const app = memoryCodemodApp({
      'CLAUDE.md': today.replace(`${ROWS}\n`, ''),
      // The budget x new declares beside the brief; the manifest default is smaller than it.
      'x.verify.json': JSON.stringify({ agentsMdMaxBytes: SCAFFOLD_AGENTS_MD_MAX_BYTES }),
    });
    expect((await codemod.run(app)).changed).toEqual(['CLAUDE.md']);
    expect(app.files['CLAUDE.md']).toBe(today);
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
    const app = memoryCodemodApp({ 'CLAUDE.md': `${HEADER}${own}${TABLE.slice(HEADER.length)}` });
    expect((await codemod.run(app)).changed).toEqual(['CLAUDE.md']);
    const text = app.files['CLAUDE.md'] ?? '';
    expect(text.split('`fixture-in-image`')).toHaveLength(2);
    expect(text).toContain(
      '| Image | a file the image ships imports no devDependency, test or dockerignored path; reported | `image-excluded-import` |',
    );
    expect((await codemod.run(app)).changed).toEqual([]);
  });

  // Review round 2 (#1796): one table reading for finding a guard and for placing its row.
  test('a row with no outer pipes names its guard: `Links | the app rule | internal-href`', async () => {
    const links = 'Links | the app rule | `internal-href`\n';
    const brief = `Rule | Detail | Refused by\n--- | --- | ---\n${links}${SIZE}`;
    const app = memoryCodemodApp({ 'CLAUDE.md': brief });
    expect((await codemod.run(app)).changed).toEqual(['CLAUDE.md']);
    const text = app.files['CLAUDE.md'] ?? '';
    expect(text.split('`internal-href`')).toHaveLength(2);
    expect(text).toBe(
      brief.replace(SIZE, `${PROMOTED_GUARD_ROWS.filter((_, at) => at !== 1).join('\n')}\n${SIZE}`),
    );
  });

  test('a pipe line in a fenced example names no guard: the row is still added', async () => {
    const example = `\`\`\`md\n${PROMOTED_GUARD_ROWS[1] ?? ''}\n\`\`\`\n\n`;
    const app = memoryCodemodApp({ 'CLAUDE.md': `${example}${TABLE}` });
    expect((await codemod.run(app)).changed).toEqual(['CLAUDE.md']);
    expect(app.files['CLAUDE.md']).toBe(`${example}${TABLE.replace(SIZE, `${ROWS}\n${SIZE}`)}`);
  });

  test('a table whose insertion point stands twice is named as such, not as missing', async () => {
    const brief = `${HEADER}${SIZE}| Colour | tokens | \`raw-colour\` |\n${SIZE}`;
    const app = memoryCodemodApp({ 'CLAUDE.md': brief });
    const result = await codemod.run(app);
    expect(result.changed).toEqual([]);
    const reason = result.skipped[0]?.reason ?? '';
    expect(reason).toContain('more than once');
    expect(reason).not.toContain('no 3-column');
    expect(reason).toContain(PROMOTED_GUARD_ROWS[0] ?? '');
    expect(app.files['CLAUDE.md']).toBe(brief);
  });

  test('a conventions table with no body rows is named as empty, not as an ambiguous anchor', async () => {
    const app = memoryCodemodApp({ 'CLAUDE.md': HEADER });
    const result = await codemod.run(app);
    expect(result.changed).toEqual([]);
    const reason = result.skipped[0]?.reason ?? '';
    expect(reason).toContain('has no body rows');
    expect(reason).not.toContain('more than once');
    expect(reason).toContain(PROMOTED_GUARD_ROWS[0] ?? '');
    expect(app.files['CLAUDE.md']).toBe(HEADER);
  });
});
