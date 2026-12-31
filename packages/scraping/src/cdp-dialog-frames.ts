// Which document a dialog of the run's own page is from. The library's event does not say, and what a
// prompt is told is for the site the run is on: on Chrome 159 a frame of another site inside the page,
// as an ad is, called `prompt()` and was handed the run's secret.

import { readStringFrom } from './cdp-arm';
import type { CdpBrowserSessionLike, CdpSessionLike, CompleteCdpPage } from './cdp-port';

export interface DialogFrames {
  /** The address of the document whose dialog is open. `undefined`: this browser does not say. */
  asking(): Promise<string | undefined>;
}

const hearsEvents = (session: CdpSessionLike): session is CdpBrowserSessionLike =>
  typeof (session as Partial<CdpBrowserSessionLike>).on === 'function';

/** Opened with the page, for a run chooses its answers in no time and may click right after. */
export async function dialogFrames(page: CompleteCdpPage): Promise<DialogFrames | undefined> {
  try {
    const session = await page.createCDPSession();
    if (!hearsEvents(session)) {
      await session.detach();
      return undefined;
    }
    let open: string | undefined;
    session.on('Page.javascriptDialogOpening', (payload) => {
      open = readStringFrom(payload, 'url');
    });
    await session.send('Page.enable');
    return {
      // The browser tells every session of a dialog at once, and answers one session in order: what
      // the library has heard is here before this answer is, with no time to wait for.
      async asking(): Promise<string | undefined> {
        await session.send('Target.getTargetInfo');
        return open;
      },
    };
  } catch {
    return undefined;
  }
}
