// What the searchable select is without a script: a real `<select name>` with its groups, no listbox.

import '../theme/ambient';
import { describe, expect, test } from 'bun:test';
import { byTag, one, renderNodes, withAttr } from '@ultimat3/core/render-nodes';
import { SearchableSelect } from './SearchableSelect';
import type { SearchableOption } from './searchable-select-view';

const ZONES: readonly SearchableOption[] = [
  { value: 'Europe/Berlin', label: 'Berlin', group: 'Europe' },
  { value: 'Europe/Zurich', label: 'Zürich', group: 'Europe' },
  { value: 'America/New_York', label: 'New York', group: 'America' },
];

describe('SearchableSelect, server render', () => {
  test('a native select carrying the name, groups and the chosen option — no listbox', () => {
    const nodes = renderNodes(SearchableSelect, {
      name: 'tz',
      options: ZONES,
      value: 'Europe/Zurich',
    });
    const select = one(byTag(nodes, 'select'), '<select>');
    expect(select.props['name']).toBe('tz');
    expect(byTag(nodes, 'optgroup').map((node) => node.props['label'])).toEqual([
      'Europe',
      'America',
    ]);
    const selected = byTag(nodes, 'option').filter((node) => node.props['selected'] === true);
    expect(selected.map((node) => node.props['value'])).toEqual(['Europe/Zurich']);
    expect(withAttr(nodes, 'role', 'listbox')).toHaveLength(0);
    expect(withAttr(nodes, 'role', 'combobox')).toHaveLength(0);
  });

  test('with no value a disabled option stands first, or the browser would send the first zone', () => {
    const first = (props: object): unknown[] => {
      const nodes = renderNodes(SearchableSelect, { name: 'tz', options: ZONES, ...props });
      const [option] = byTag(nodes, 'option');
      return ['value', 'disabled', 'selected', 'children'].map((prop) => option?.props[prop]);
    };
    expect(first({ placeholder: 'Pick one' })).toEqual(['', true, true, 'Pick one']);
    expect(first({}).slice(0, 3)).toEqual(['', true, true]);
    expect(first({ value: 'Europe/Berlin' }).slice(0, 3)).toEqual(['', true, false]);
    // Several can be none of them.
    expect(first({ multiple: true }).slice(0, 2)).toEqual(['Europe/Berlin', false]);
  });

  test('a value naming no option is refused on the server too, the value named', () => {
    expect(() =>
      renderNodes(SearchableSelect, { name: 'tz', options: ZONES, value: 'Mars/Olympus' }),
    ).toThrow(/Mars\/Olympus/);
  });

  test('many values: a native multiple select', () => {
    const nodes = renderNodes(SearchableSelect, {
      name: 'tz',
      options: ZONES,
      multiple: true,
      value: ['Europe/Berlin', 'America/New_York'],
    });
    expect(one(byTag(nodes, 'select'), '<select>').props['multiple']).toBe(true);
    const selected = byTag(nodes, 'option').filter((node) => node.props['selected'] === true);
    expect(selected).toHaveLength(2);
  });
});
