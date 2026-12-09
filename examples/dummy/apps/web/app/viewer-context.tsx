/**
 * The viewer (locale + IANA zone) of this request, so a component three levels down renders a date
 * in the right zone without every page threading a prop. Read from the request's actor, never a
 * Solid context: a server page renders through the framework's inert JSX factory, with no owner —
 * Solid 2's `useContext` throws there, and Solid 1's quietly answered the UTC default.
 */

import { useActor } from '../shared/actor';
import type { Viewer } from '../shared/viewer';
import { viewerOf } from '../shared/viewer';

/** The signed-in member's own locale and zone: `app/` renders for a member, always. */
export const useViewer = (): Viewer => viewerOf(useActor().member);
