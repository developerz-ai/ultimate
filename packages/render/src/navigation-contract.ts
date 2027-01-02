/**
 * What the client router offers the page it runs on, and what one navigation is asked with. Types
 * only, split from `navigation.ts` so that file is the controller and nothing else.
 */

import type { RefreshRun } from './navigation-refresh';

export interface NavigateOptions {
  readonly method?: 'GET' | 'POST';
  readonly body?: BodyInit;
  /** The page a POST's form is on: where an answer that refuses it is addressed (`recordEntry`). */
  readonly page?: string;
  /** `push` for a new visit, `replace` for the same URL, `none` for a back/forward. */
  readonly history?: 'push' | 'replace' | 'none';
  /** Redirects already followed for this navigation. */
  readonly hops?: number;
  /**
   * One of them followed a form that was the page on screen, and this takes its place: a page, whatever
   * it declares. A dialog there would show the answer above the text it answers, at the form's address,
   * and closing it would offer to send it again.
   */
  readonly takesPage?: boolean;
  /** The URL's hash addressed it: a modal, or nothing — never a page (`presentation`). */
  readonly fromHash?: boolean;
  /** The page on screen again, for the same visitor (`navigation-refresh.ts`). */
  readonly refresh?: RefreshRun | undefined;
}

export interface NavigationRouter {
  navigate(url: string, options?: NavigateOptions): Promise<void>;
  prefetch(url: string): void;
  /**
   * The page fetched again and swapped in where it is scrolled, unless `held()` says the visitor
   * is busy. `true` once it landed, `'failed'` when it failed quietly (`refreshFailsQuietly`),
   * `false` when held, yielded to another navigation, or a modal was open. With a `held` the
   * visitor waits for nothing, so the page shows no progress (`showsProgress`).
   */
  refresh(held?: () => boolean): Promise<RefreshRun['settled']>;
  /** `path` as the modal over this page (`#<path>`); anything but a modal of this tab: nothing. */
  openModal(path: string): Promise<void>;
  /** As Escape: Back through the router's own entry, else the hash dropped in place. */
  closeModal(): void;
  stop(): void;
}
