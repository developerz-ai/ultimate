// What `mountOver` leaves open, asserted as it is today: the pin of the Known-Gaps row on a
// `contenteditable`. A red test here is a gap that closed: delete the row with it.

import { expect, test } from 'bun:test';
import { mountOver } from '@ultimat3/render/client';
import { FakeControl, type FakePage } from '../../render/src/island-mount-fixture';

test('known gap: text typed into a contenteditable before its island mounts is lost', () => {
  const page: FakePage = { activeElement: null };
  const words = (text: string): FakeControl => new FakeControl(page, '#text', { text });
  const drawn = (): readonly [FakeControl, FakeControl] => [
    new FakeControl(page, 'TEXTAREA', { type: 'textarea', name: 'note', defaultValue: 'server' }),
    new FakeControl(page, 'DIV', { id: 'editable' }, [words('server')]),
  ];
  const [field, editable] = drawn();
  const root = new FakeControl(page, 'DIV', {}, [field, editable]);
  // A visitor in both: the boot runtime marks what heard a trusted `input`, whatever it is.
  for (const node of [field, editable]) node.__e = 1;
  field.value = 'typed';
  editable.childNodes = [words('typed')];
  expect(root.textContent).toBe('typed');

  const [live, liveEditable] = drawn();
  mountOver(root as unknown as HTMLElement, () => {
    for (const node of [live, liveEditable]) root.appendChild(node);
    return () => undefined;
  });
  // The field beside it is carried over, so what is lost is the element's kind and not the edit.
  expect(live.value).toBe('typed');
  expect(liveEditable.textContent).toBe('server');
});
