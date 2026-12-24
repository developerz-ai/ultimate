// A form that carries a key (`@ultimat3/action`'s `useFormKey`) is still the same form at its next
// render, so a refused submission gives the text back: the key is new, the form is not.

import { describe, expect, test } from 'bun:test';
import { AT, bodyOf, control, form, show, tabStorage } from './navigation-draft-fixture';
import { FORM_KEY_NAME } from './navigation-draft-form';

/** The form of row `row`, as one render of it left the server: `extra` is its last hidden field. */
const rendered = (row: string, body: string, extra: string, name = FORM_KEY_NAME) =>
  form(row, body, {}, [control('input', name, 'hidden', { value: extra })]);

/** What the next render of the page shows in its box once `sent` was refused. */
const afterRefusal = (
  sent: ReturnType<typeof rendered>,
  next: ReturnType<typeof rendered>,
): string => {
  const storage = tabStorage();
  const page = show(storage, [sent]);
  page.keep(sent);
  page.answered({ location: AT, refused: true });
  show(storage, [next]).restore();
  return bodyOf(next);
};

describe('a refused form that carries a form key', () => {
  test('gets its text back in the next render, whose key is another', () => {
    expect(
      afterRefusal(rendered('7', 'typed', 'a'.repeat(32)), rendered('7', '', 'b'.repeat(32))),
    ).toBe('typed');
  });

  test('gets it back where the next render had no key to give', () => {
    expect(afterRefusal(rendered('7', 'typed', 'a'.repeat(32)), rendered('7', '', ''))).toBe(
      'typed',
    );
  });

  test('any other hidden field still says which row it is', () => {
    expect(
      afterRefusal(rendered('7', 'typed', 'x', 'version'), rendered('7', '', 'y', 'version')),
    ).toBe('');
    expect(afterRefusal(rendered('7', 'typed', 'a'), rendered('8', '', 'b'))).toBe('');
  });

  test('the name is the one @ultimat3/action posts', async () => {
    const source = await Bun.file(new URL('../../action/src/form-key.ts', import.meta.url)).text();
    expect(source).toContain(`export const FORM_KEY_FIELD = '${FORM_KEY_NAME}';`);
  });
});
