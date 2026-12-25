/**
 * Install prompt handling. Two rules: capture `beforeinstallprompt` so the browser's own
 * bar is suppressed and the app owns the moment, and NEVER prompt on first paint — an
 * install prompt before the user knows what the app is converts worse and is dismissed
 * permanently on some platforms.
 */

// `/page`: the browser-safe subpath — this file is in `@ultimat3/pwa/client`'s graph.
import { finiteCount } from '@ultimat3/core/page';

/** A minimal signal so this file needs no framework runtime. */
export interface ReadSignal<T> {
  (): T;
  subscribe(listener: (value: T) => void): () => void;
}

interface WritableSignal<T> extends ReadSignal<T> {
  set(value: T): void;
}

function createSignal<T>(initial: T): WritableSignal<T> {
  let value = initial;
  const listeners = new Set<(value: T) => void>();
  const read = (() => value) as WritableSignal<T>;
  read.set = (next: T): void => {
    if (Object.is(next, value)) return;
    value = next;
    for (const listener of listeners) listener(next);
  };
  read.subscribe = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  return read;
}

export type InstallOutcome = 'accepted' | 'dismissed' | 'unavailable' | 'too-early';

export interface BeforeInstallPromptEventLike {
  preventDefault(): void;
  prompt(): Promise<void>;
  readonly userChoice: Promise<{ readonly outcome: 'accepted' | 'dismissed' }>;
}

/** Structural view of the host, so this runs under `bun test` with no DOM. */
export interface InstallHost {
  addEventListener(type: string, handler: (event: unknown) => void): void;
  removeEventListener(type: string, handler: (event: unknown) => void): void;
  /** `navigator.userAgent`. */
  readonly userAgent: string;
  /** True when already running as an installed app. */
  readonly standalone: boolean;
  /** `navigator.maxTouchPoints`, what tells an iPad from a Mac. Absent, the browser's own is read. */
  readonly maxTouchPoints?: number;
  readonly now: () => number;
}

export interface InstallOptions {
  readonly host: InstallHost;
  /** How long the user must have been on the page before a prompt is allowed. */
  readonly minEngagementMs?: number;
}

/** Long enough that the prompt follows intent, short enough to still be useful. */
export const MIN_ENGAGEMENT_MS = 30_000;

export interface IosGuidance {
  readonly platform: 'ios';
  /** i18n key — never a literal string. */
  readonly instructionKey: string;
  readonly stepKeys: readonly string[];
}

export interface InstallController {
  readonly canInstall: ReadSignal<boolean>;
  readonly installed: ReadSignal<boolean>;
  /** iOS has no `beforeinstallprompt`; it needs a guided flow instead. */
  readonly iosGuidance: IosGuidance | null;
  prompt(): Promise<InstallOutcome>;
  dispose(): void;
}

export function installController(options: InstallOptions): InstallController {
  const host = options.host;
  // `now() - startedAt < NaN` is false at every instant, so a threshold that arrived non-finite
  // does not shorten the wait — it deletes it, and the prompt fires on first paint. `0` stays
  // legal: "ask as soon as the browser offers" is a decision, and it is a comparison that works.
  const minEngagementMs = finiteCount(
    'installController',
    'minEngagementMs',
    options.minEngagementMs ?? MIN_ENGAGEMENT_MS,
  );
  const startedAt = host.now();

  const canInstall = createSignal(false);
  const installed = createSignal(host.standalone);
  let deferred: BeforeInstallPromptEventLike | null = null;

  const onBeforeInstallPrompt = (event: unknown): void => {
    const candidate = event as BeforeInstallPromptEventLike;
    if (typeof candidate?.prompt !== 'function') return;
    // Suppress the browser bar; the app decides when to ask.
    candidate.preventDefault();
    deferred = candidate;
    canInstall.set(true);
  };

  const onInstalled = (): void => {
    deferred = null;
    canInstall.set(false);
    installed.set(true);
  };

  host.addEventListener('beforeinstallprompt', onBeforeInstallPrompt);
  host.addEventListener('appinstalled', onInstalled);

  return {
    canInstall,
    installed,
    iosGuidance: iosInstallGuidance(host.userAgent, host.standalone, host.maxTouchPoints),

    async prompt(): Promise<InstallOutcome> {
      if (deferred === null) return 'unavailable';
      if (host.now() - startedAt < minEngagementMs) return 'too-early';
      await deferred.prompt();
      const choice = await deferred.userChoice;
      deferred = null;
      canInstall.set(false);
      return choice.outcome;
    },

    dispose(): void {
      host.removeEventListener('beforeinstallprompt', onBeforeInstallPrompt);
      host.removeEventListener('appinstalled', onInstalled);
    },
  };
}

const IOS_UA = /iphone|ipad|ipod/i;
/** What Safari on an iPad has said since iPadOS 13, unless the visitor asks for the mobile site. */
const MAC_UA = /macintosh/i;

const ownTouchPoints = (): number =>
  (globalThis as { navigator?: { maxTouchPoints?: number } }).navigator?.maxTouchPoints ?? 0;

/**
 * Safari never fires `beforeinstallprompt`; the only install path is Share → Add. An iPad sends a
 * Mac's user agent, and is told from one by its touch screen: no Mac has more than one touch point.
 */
export function iosInstallGuidance(
  userAgent: string,
  standalone: boolean,
  maxTouchPoints: number = ownTouchPoints(),
): IosGuidance | null {
  if (standalone) return null;
  if (!IOS_UA.test(userAgent) && !(MAC_UA.test(userAgent) && maxTouchPoints > 1)) return null;
  return {
    platform: 'ios',
    instructionKey: 'pwa.install.ios.instruction',
    stepKeys: ['pwa.install.ios.step.share', 'pwa.install.ios.step.addToHome'],
  };
}
