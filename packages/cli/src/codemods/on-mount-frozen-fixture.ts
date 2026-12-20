// FROZEN at v31.63.2: the two `onMount` shapes that release shipped — the reference app's posts
// board (`examples/dummy/apps/web/app/posts/board/board.island.tsx`, its imports and first lines)
// and `x new --shape dashboard`'s motion island (`templates/shapes/dashboard-motion.ts`, the
// `${ISLAND}` stylesheet left out). The on-mount codemod's input; test support, never rendered.

export const FROZEN_BOARD_ISLAND = `import type { CatalogSubset } from '@ultimat3/i18n/subset';
import { Board, type SortMove, setSolidRuntime, UiProvider } from '@ultimat3/ui';
import type { JSX } from 'solid-js';
import {
  createContext,
  createEffect,
  createMemo,
  createRoot,
  createSignal,
  onCleanup,
  onMount,
  useContext,
} from 'solid-js';
import { render } from 'solid-js/web';

export function PostBoard(props: BoardIslandProps): JSX.Element {
  const [posts, setPosts] = createSignal<readonly BoardPost[]>(props.posts);
  let surface: HTMLDivElement | undefined;
  // The server's board is already on screen: only a card that arrives AFTER the first paint — one
  // moved into another column — enters with a fade, so loading the page never flickers.
  let painted = false;
  onMount(() => {
    painted = true;
  });
  return <div ref={surface}>{posts().length}</div>;
}
`;

export const FROZEN_DASHBOARD_MOTION = `import { Button, setSolidRuntime } from '@ultimat3/ui';
import { inView, layout, type MotionFrame, Presence, stagger } from '@ultimat3/ui/motion';
import type { JSX } from 'solid-js';
import {
  createContext,
  createEffect,
  createMemo,
  createRoot,
  createSignal,
  onCleanup,
  onMount,
  useContext,
} from 'solid-js';
import { render } from 'solid-js/web';

function DashboardMotion(props: DashboardMotionProps): JSX.Element {
  const [shown, setShown] = createSignal(false);
  onMount(() => onCleanup(revealLists()));
  const toggle = (): void => {
    layout(flowing(), () => setShown(!shown()), { duration: 'fast', easing: 'snappy' });
  };
  return <button onClick={toggle}>{shown() ? props.close : props.open}</button>;
}
`;
