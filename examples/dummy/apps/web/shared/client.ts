/**
 * The typed read client of the public pages: `queries.publicPost({ slug })` is a
 * `GET /_x/query/public-post` to this app. `site/` may not import `app/`, where the queries live, so
 * it reads them over HTTP, as anybody. `Api` is imported as a type only, so no module edge exists.
 *
 * An `app/` page needs none of this: its `load` imports the query and calls it, as the member who
 * asked (`app/posts/board/page.tsx`). Through a client that read is a second request, which signs
 * the member in again and spends their rate limit twice. An island's writes: `browser-client.ts`.
 */

import { queryClient } from '@ultimat3/query';
import type { Api } from '../api';
import { appOrigin } from './app-origin';

export const queries = queryClient<Api['queries']>({
  // Read when a read is taken, never at import: `x build` names its own origin while it renders.
  get baseUrl() {
    return appOrigin();
  },
});
