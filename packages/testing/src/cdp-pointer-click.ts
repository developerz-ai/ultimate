// One responsibility: `pointerClick` on one tab — run the in-page actionability wait
// (`cdp-pointer-probe.ts`), move the pointer there, judge the target again from where the pointer is,
// then press and release. Its half of the tab is a function over the two calls it needs, so it is
// tested over a fake connection without a tab.

import { CdpCallFailedError, CdpTimeoutError } from '@ultimat3/scraping/cdp';
import { type PointerProbe, pointerProbe } from './cdp-pointer-probe';

/** How many times a click re-aims after the pointer's own move changed the page. */
const POINTER_SETTLES = 3;

/** What `pointerClickOn` needs of a tab: one CDP call on its session, one page expression. */
export interface PointerClickTab {
  readonly send: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  readonly evaluate: (expression: string) => Promise<unknown>;
  /** The wait's budget, and the deadline a refusal names. */
  readonly timeoutMs: number;
}

export async function pointerClickOn(selector: string, tab: PointerClickTab): Promise<void> {
  const probeOf = async (
    prefer?: readonly [number, number],
  ): Promise<readonly [number, number]> => {
    const probe = (await tab.evaluate(
      pointerProbe(selector, tab.timeoutMs, prefer ?? null),
    )) as PointerProbe | null;
    if (probe === null || typeof probe !== 'object' || 'missing' in probe) {
      const hidden =
        probe !== null && typeof probe === 'object' && 'unsearched' in probe
          ? probe.unsearched
          : undefined;
      throw new CdpCallFailedError({
        method: `pointerClick(${selector})`,
        detail:
          hidden === undefined || hidden.length === 0
            ? 'no element in the document matches that selector'
            : `no element in the document matches that selector, and this page has ${hidden.join(' and ')}: a selector searches the top document only, never inside them`,
      });
    }
    if ('blocked' in probe) {
      throw new CdpTimeoutError({
        method: `pointerClick(${selector}) was not actionable: ${probe.blocked}`,
        timeoutMs: tab.timeoutMs,
      });
    }
    return probe.at;
  };
  const mouse = (type: string, x: number, y: number) =>
    tab.send('Input.dispatchMouseEvent', {
      type,
      x,
      y,
      button: type === 'mouseMoved' ? 'none' : 'left',
      clickCount: type === 'mouseMoved' ? 0 : 1,
    });
  // Moving the pointer is itself an event the page answers (a `mouseenter` that opens a menu over
  // the target), so the target is judged again from where the pointer now is, and pressed only
  // when that answer is the point it moved to. A few settles, then the last answer's reason.
  let [x, y] = await probeOf();
  for (let attempt = 0; attempt < POINTER_SETTLES; attempt += 1) {
    await mouse('mouseMoved', x, y);
    const [nextX, nextY] = await probeOf([x, y]);
    const held = nextX === x && nextY === y;
    [x, y] = [nextX, nextY];
    if (held) break;
    if (attempt === POINTER_SETTLES - 1) {
      throw new CdpTimeoutError({
        method: `pointerClick(${selector}) was not actionable: its position kept changing as the pointer reached it`,
        timeoutMs: tab.timeoutMs,
      });
    }
  }
  await mouse('mousePressed', x, y);
  await mouse('mouseReleased', x, y);
}
