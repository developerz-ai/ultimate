// The scriptless popover: the button and the panel naming each other is the whole mechanism, so
// that wiring is asserted off the node tree; the anchoring an engine may lack is asserted off the
// compiled stylesheet, where it must sit behind its feature query.

import '../theme/ambient';
import { describe, expect, test } from 'bun:test';
import { byTag, one, type RenderNode, renderNodes, withAttr } from '@ultimat3/core/render-nodes';
import { compileScssFile } from '../sass-probe-fixture';
import { NativePopover } from './NativePopover';

const SHEET = Bun.fileURLToPath(new URL('./NativePopover.module.scss', import.meta.url));

const popover = (extra: Record<string, unknown> = {}): RenderNode[] =>
  renderNodes(NativePopover, { trigger: 'Acme', label: 'Your orgs', children: 'panel', ...extra });

describe('NativePopover', () => {
  test('the button opens the panel by id, and the panel is a named dialog', () => {
    const nodes = popover({ id: 'org-menu' });
    const button = one(byTag(nodes, 'button'), '<button>');
    const panel = one(withAttr(nodes, 'popover', 'auto'), 'the panel');
    expect(button.props['type']).toBe('button');
    expect(button.props['popovertarget']).toBe('org-menu');
    expect(button.props['children']).toBe('Acme');
    expect(panel.props['id']).toBe('org-menu');
    expect(panel.props['role']).toBe('dialog');
    expect(panel.props['aria-label']).toBe('Your orgs');
    expect(panel.props['children']).toBe('panel');
    // Focus moves into the panel on open, by the platform's popover focusing steps.
    expect(panel.props['autofocus']).toBe(true);
    expect(panel.props['tabindex']).toBe(-1);
  });

  test('with no id, each one gets its own and its button still points at it', () => {
    const ids = [popover(), popover()].map((nodes) => {
      const target = one(byTag(nodes, 'button'), '<button>').props['popovertarget'];
      expect(one(withAttr(nodes, 'popover', 'auto'), 'panel').props['id']).toBe(target);
      return target;
    });
    expect(typeof ids[0]).toBe('string');
    expect(ids[0]).not.toBe(ids[1]);
  });

  test('a trigger with no text is named; one with text is named by it', () => {
    const named = one(byTag(popover({ trigger: '', triggerLabel: 'Account' }), 'button'), 'button');
    expect(named.props['aria-label']).toBe('Account');
    expect(one(byTag(popover(), 'button'), 'button').props['aria-label']).toBeUndefined();
  });

  test('the panel lines up with the edge it is given', () => {
    const classOf = (align: string | undefined): unknown =>
      one(withAttr(popover({ align }), 'popover', 'auto'), 'panel').props['class'];
    expect(classOf(undefined)).toBe(classOf('start'));
    expect(classOf('end')).not.toBe(classOf('start'));
  });

  // Zero script is the reason it exists: a handler on any node would make it an island.
  test('ships no script: not one node carries an event handler', () => {
    const handlers = popover().flatMap((node) =>
      Object.keys(node.props).filter(
        (name) =>
          /^on[A-Z]/.test(name) && node.props[name] !== undefined && node.props[name] !== null,
      ),
    );
    expect(handlers).toEqual([]);
  });

  test('anchoring is behind its feature query, so an older engine keeps the centred panel', async () => {
    const css = await compileScssFile(SHEET);
    // Each `@supports` block holds one rule, so a lazy match to its closing pair is the block.
    const gated = /@supports \(position-area: block-end\)\s*\{[^{}]*\{[^{}]*\}\s*\}/g;
    expect([...css.matchAll(gated)].length).toBe(3);
    const ungated = css.replace(gated, '');
    expect(ungated).not.toContain('position-area');
    expect(ungated).not.toContain('position-try');
    expect(ungated).not.toMatch(/inset:\s*auto/);
  });
});
