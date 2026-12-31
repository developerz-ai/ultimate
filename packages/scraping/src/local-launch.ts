// One browser started for one session, and what has to go with it: a profile nobody named is ours
// and is removed, and a run stopped while Chrome is still starting does not wait for it.

import type { ThrowawayProfile } from './cdp-launch-profile';
import { throwawayProfile } from './cdp-launch-profile';
import { CLOSE_GRACE_MS } from './cdp-launch-reap';
import type { CdpBrowserLike, CdpLauncherLike } from './cdp-port';
import { browserUnreachable } from './error-throws';
import { untilStopped } from './until-stopped';

export interface StartedBrowser {
  readonly browser: CdpBrowserLike;
  /** Removes the profile, once the browser is closed. Nothing for one the app named. Never throws. */
  forget(): Promise<void>;
}

export interface LocalLaunch {
  readonly launch: NonNullable<CdpLauncherLike['launch']>;
  readonly driver: string;
  readonly options: Readonly<Record<string, unknown>> & { readonly args: readonly string[] };
  readonly signal?: AbortSignal | undefined;
  /** Closes one that came too late, or kills it. Never waits for ever, never throws. */
  end(browser: CdpBrowserLike): Promise<void>;
}

const namesProfile = ({ options }: LocalLaunch): boolean =>
  options['userDataDir'] !== undefined ||
  options.args.some((arg) => /^--?user-data-dir(=|$)/i.test(arg));

const forgetting = (profile: ThrowawayProfile | undefined) => {
  if (profile === undefined) return () => Promise.resolve();
  // Read before the browser goes: one that exits cleanly removes the link that says where it is.
  let singleton = profile.singletonDir();
  return async (): Promise<void> => {
    singleton ??= profile.singletonDir();
    // No settle: the launcher answered its close once the process had ended.
    await profile.remove(singleton, CLOSE_GRACE_MS, 0);
  };
};

export async function startLocal(init: LocalLaunch): Promise<StartedBrowser> {
  init.signal?.throwIfAborted();
  let profile: ThrowawayProfile | undefined;
  let starting: Promise<CdpBrowserLike> | undefined;
  try {
    profile = namesProfile(init) ? undefined : throwawayProfile();
    const userDataDir = profile === undefined ? {} : { userDataDir: profile.path };
    const launching = (): Promise<CdpBrowserLike> => {
      starting = init.launch({ ...init.options, ...userDataDir });
      return starting;
    };
    const browser = await untilStopped(launching, init.signal);
    return { browser, forget: forgetting(profile) };
  } catch (thrown) {
    // Not awaited: a Chrome that hangs as it starts answers when the launcher's own deadline
    // passes, three minutes by default, and the run is over now.
    const late = starting?.then((browser) => init.end(browser));
    void Promise.resolve(late)
      .catch(() => undefined)
      .then(forgetting(profile));
    if (init.signal?.aborted === true) throw init.signal.reason;
    throw browserUnreachable(init.driver, thrown);
  }
}
