// Which islands a route renders: the ones its page names, plus a shared frame's when the page
// imports the frame. Read from real files, because barrels, aliases and unused imports are on disk.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: `node:` by necessity — Bun ships no recursive delete, and a fixture root may not exist.
import { rm } from 'node:fs/promises';
// why: Bun exposes no path API — nothing native joins a directory to a file.
import { join } from 'node:path';
import { islandReferences } from './island-groups';
import { renderedIslands } from './island-route-reach';
import { processRoot } from './process-root-fixture';

const ROOT = processRoot(join(import.meta.dir, '..', '.island-fixture', 'route-reach'));
const BELL = 'apps/web/shared/bell.island.tsx';
const FEED = 'apps/web/app/feed/feed.island.tsx';
const FEED_PAGE = 'apps/web/app/feed/page.tsx';
const ABOUT_PAGE = 'apps/web/app/about/page.tsx';
const MOUNT = 'export function mount(): void {}\n';

const write = (path: string, source: string): Promise<number> =>
  Bun.write(join(ROOT, path), source);

const rendered = async () =>
  renderedIslands(ROOT, await islandReferences(ROOT, new Set([BELL, FEED])));

beforeEach(async () => {
  await rm(ROOT, { recursive: true, force: true });
  await write(BELL, MOUNT);
  await write(FEED, MOUNT);
  await write(
    'apps/web/shared/frame.tsx',
    `import { island } from '@ultimat3/render';
const Bell = island({ src: '~/${BELL}' });
export const Frame = (props: { children: unknown }) => <div><Bell />{props.children}</div>;
`,
  );
  await write('apps/web/shared/button.tsx', 'export const Button = () => <button>go</button>;\n');
});

afterEach(async () => {
  await rm(ROOT, { recursive: true, force: true });
});

const FEED_ISLAND = `const Feed = island({ src: './feed.island.tsx' });\n`;

describe('renderedIslands', () => {
  test('a page importing the frame renders its island beside its own', async () => {
    await write(
      FEED_PAGE,
      `import { Frame } from '../../shared/frame';\n${FEED_ISLAND}export const Page = () => <Frame><Feed /></Frame>;\n`,
    );
    await write(
      ABOUT_PAGE,
      `import { Frame } from '../../shared/frame';\nexport const Page = () => <Frame>about</Frame>;\n`,
    );
    const routes = await rendered();
    expect(routes.get(FEED_PAGE)).toEqual(new Set([FEED, BELL]));
    expect(routes.get(ABOUT_PAGE)).toEqual(new Set([BELL]));
  });

  test('through a layout and an aliased re-export: the names asked for are followed', async () => {
    await write('apps/web/shared/index.ts', `export { Frame as Shell } from './frame';\n`);
    await write(
      'apps/web/app/layout.tsx',
      `import { Shell } from '../shared';\nexport const Layout = (p: { children: unknown }) => <Shell>{p.children}</Shell>;\n`,
    );
    await write(
      FEED_PAGE,
      `import { Layout as L } from '../layout';\n${FEED_ISLAND}export const Page = () => <L><Feed /></L>;\n`,
    );
    expect((await rendered()).get(FEED_PAGE)).toEqual(new Set([FEED, BELL]));
  });

  test('a barrel that also exports the frame does not render it for a page taking a button and a link', async () => {
    await write(
      'apps/web/shared/index.ts',
      `export { Frame } from './frame';\nexport { Button } from './button';\nexport * from './link';\n`,
    );
    await write('apps/web/shared/link.tsx', 'export const Link = () => <a href="/">home</a>;\n');
    await write(
      FEED_PAGE,
      `import { Button, Link } from '../../shared';\n${FEED_ISLAND}export const Page = () => <Button><Link /><Feed /></Button>;\n`,
    );
    expect((await rendered()).get(FEED_PAGE)).toEqual(new Set([FEED]));
  });

  test('a star export, a namespace import and a default export are followed', async () => {
    await write('apps/web/shared/all.ts', `export * from './button';\nexport * from './frame';\n`);
    await write(
      FEED_PAGE,
      `import * as ui from '../../shared/all';\n${FEED_ISLAND}export const Page = () => <ui.Frame><Feed /></ui.Frame>;\n`,
    );
    await write(
      'apps/web/app/shell.tsx',
      `import { Frame } from '../shared/all';\nexport default function Shell() { return <Frame>x</Frame>; }\n`,
    );
    await write(
      ABOUT_PAGE,
      `import Shell from '../shell';\nexport const Page = () => <Shell />;\n`,
    );
    const routes = await rendered();
    expect(routes.get(FEED_PAGE)).toEqual(new Set([FEED, BELL]));
    expect(routes.get(ABOUT_PAGE)).toEqual(new Set([BELL]));
  });

  test('an import the page never uses, or only as a type, renders nothing', async () => {
    await write(
      FEED_PAGE,
      `import { Frame } from '../../shared/frame';\n${FEED_ISLAND}export const Page = () => <Feed />;\n`,
    );
    await write(
      ABOUT_PAGE,
      `import type { Frame } from '../../shared/frame';\nexport const Page = (p: { f: typeof Frame }) => <p>{String(p)}</p>;\n`,
    );
    const routes = await rendered();
    expect(routes.get(FEED_PAGE)).toEqual(new Set([FEED]));
    expect(routes.has(ABOUT_PAGE)).toBe(false);
  });

  test('an import cycle ends', async () => {
    await write(
      'apps/web/app/a.tsx',
      `import { B } from './b';\nexport const A = () => <B />;\nexport * from './b';\n`,
    );
    await write(
      'apps/web/app/b.tsx',
      `import { A } from './a';\nimport { Frame } from '../shared/frame';\nexport const B = () => <Frame><A /></Frame>;\nexport * from './a';\n`,
    );
    await write(
      ABOUT_PAGE,
      `import { A, Missing } from '../a';\nexport const Page = () => <A><Missing /></A>;\n`,
    );
    expect((await rendered()).get(ABOUT_PAGE)).toEqual(new Set([BELL]));
  });

  test('a page that does not parse keeps the islands it names, and stops the walk there', async () => {
    await write(
      FEED_PAGE,
      `import { Frame } from '../../shared/frame';\n${FEED_ISLAND}export const Page = <<<;\n`,
    );
    expect((await rendered()).get(FEED_PAGE)).toEqual(new Set([FEED]));
  });
});
