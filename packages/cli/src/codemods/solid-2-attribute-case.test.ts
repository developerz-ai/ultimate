// Native JSX DOM attributes move to Solid 2's lowercase spellings; component props keep their own
// names, and a file this cannot parse is reported rather than rewritten by a guess.

import { describe, expect, test } from 'bun:test';
import { memoryCodemodApp } from './codemod';
import { codemod } from './solid-2-attribute-case';

const PAGE = 'apps/web/app/home.tsx';

describe('codemod · solid-2-attribute-case', () => {
  test('is a codemod of the 32.0.0 hop, first carried by 33.1.0', () => {
    expect(codemod.id).toBe('solid-2-attribute-case');
    expect(codemod.since).toBe('32.0.0');
    expect(codemod.shippedIn).toBe('33.1.0');
  });

  test('lowercases every legacy DOM spelling on native tags only', async () => {
    const app = memoryCodemodApp({
      [PAGE]: `export function Home() {\n  return (\n    <div contentEditable={true} spellCheck={false} crossOrigin="anonymous">\n      <input minLength={2} maxLength={8} tabIndex={0} autoComplete="off" readOnly autoFocus />\n      <form noValidate={true} />\n      <Input minLength={2} maxLength={8} tabIndex={0} autoFocus={true} />\n    </div>\n  );\n}\n`,
    });
    const result = await codemod.run(app);
    expect(result.skipped).toEqual([]);
    expect(result.changed).toEqual([PAGE]);
    expect(app.files[PAGE]).toBe(
      `export function Home() {\n  return (\n    <div contenteditable={true} spellcheck={false} crossorigin="anonymous">\n      <input minlength={2} maxlength={8} tabindex={0} autocomplete="off" readonly autofocus />\n      <form novalidate={true} />\n      <Input minLength={2} maxLength={8} tabIndex={0} autoFocus={true} />\n    </div>\n  );\n}\n`,
    );
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });

  test('valid and already-lowercase attributes are untouched, and no match is no change', async () => {
    const source = 'export const view = () => <label htmlFor="a" class="x" minlength={2} />;\n';
    const app = memoryCodemodApp({ [PAGE]: source, 'apps/web/app/view.jsx': source });
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
    expect(app.files[PAGE]).toBe(source);
    expect(await codemod.run(memoryCodemodApp({}))).toEqual({ changed: [], skipped: [] });
  });

  test('a nested tag inside an expression, and a namespaced or member tag', async () => {
    const app = memoryCodemodApp({
      [PAGE]:
        'export const L = () => <ul>{items.map((i) => <li tabIndex={i} />)}<ui.Input readOnly /><svg:a tabIndex={0} /></ul>;\n',
      'node_modules/x/index.tsx': 'export const X = () => <input readOnly />;\n',
      'apps/web/node_modules/y/index.tsx': 'export const Y = () => <input readOnly />;\n',
    });
    expect(await codemod.run(app)).toEqual({ changed: [PAGE], skipped: [] });
    expect(app.files[PAGE]).toBe(
      'export const L = () => <ul>{items.map((i) => <li tabindex={i} />)}<ui.Input readOnly /><svg:a tabIndex={0} /></ul>;\n',
    );
    expect(app.files['apps/web/node_modules/y/index.tsx']).toContain('readOnly');
  });

  test('an unparseable file is reported and left as it was', async () => {
    const broken = 'export const x = <input minLength={2};\n';
    const app = memoryCodemodApp({ [PAGE]: broken });
    const result = await codemod.run(app);
    expect(result.changed).toEqual([]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]?.path).toBe(PAGE);
    expect(result.skipped[0]?.reason).toContain('could not parse');
    expect(app.files[PAGE]).toBe(broken);
  });
});
