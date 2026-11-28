// The dev door's surface: `DEV_PANELS` and `devDashboard` are the one way to a panel. A panel
// exported by name is a second way to it (removed in major 32).

import { describe, expect, test } from 'bun:test';
import * as dev from './index';

describe('unit · @ultimat3/admin/dev surface', () => {
  test('no individual panel is exported; the list and the dashboard are', () => {
    const exported = Object.keys(dev);
    expect(exported.filter((name) => /Panel$/.test(name) && name !== 'panelPayload')).toEqual([]);
    expect(exported).toContain('DEV_PANELS');
    expect(exported).toContain('devDashboard');
    expect(dev.DEV_PANELS.map((panel) => panel.key)).toEqual([
      'routes',
      'timeline',
      'live',
      'jobs',
      'db',
      'mail',
      'cache',
      'policy',
      'manifest',
    ]);
  });
});
