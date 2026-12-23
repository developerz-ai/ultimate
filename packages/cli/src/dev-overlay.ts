// What `x dev` answers at the URL of a page whose module did not load. Such a page registered no
// route, so its address was the app's own 404, "Page not found", while the reason sat in the
// terminal: the developer looking at the browser was told the page they just saved does not exist.
// Development only — a container refuses to boot half loaded (`serve-boot.ts`).

import { UltimateError } from '@ultimat3/core';
import type { Route } from '@ultimat3/http';
import { routeFor, routePathFromFile } from '@ultimat3/render';
import type { Finding } from './output';

/** A route file, on the two surfaces that hold one. */
const PAGE_FILE = /^apps\/[^/]+\/(?:site|app)\/(?:.*\/)?page\.tsx$/;
/** `:5` or `:5:13` after a path. */
const POSITION = /(?::\d+){1,2}$/;

/**
 * The page `finding` took down: the module whose load failed (`meta.module`, when the fault is in a
 * file it imports), else the file the finding is about.
 */
function pageOf(finding: Finding): string | undefined {
  const module = finding.meta?.['module'];
  const file = typeof module === 'string' ? module : (finding.at ?? '').replace(POSITION, '');
  return PAGE_FILE.test(file) ? file : undefined;
}

/**
 * The finding, thrown: one code, cause and fix in the overlay, the problem document and the
 * terminal. The source line rides as the stack, which is the block the overlay prints verbatim and
 * where a reader looks for a position; there is no other stack, since nothing ran.
 */
export class PageNotLoadedError extends UltimateError {
  constructor(finding: Finding) {
    super({
      code: finding.code,
      cause: finding.cause,
      fix: finding.fix,
      ...(finding.docs === undefined ? {} : { docs: finding.docs }),
    });
    const place = finding.at === undefined ? [] : [`    at ${finding.at}`];
    this.stack = [`${this.name}: ${this.message}`, ...(finding.frame ?? []), ...place].join('\n');
  }
}

/**
 * One route per page that did not load, answering its own finding. Built with the route table, at
 * boot: a finding that appears, changes or clears restarts the process (`dev-rebuild-remount.ts`),
 * so the save that repairs the page is what puts the page back. `auth: 'public'` because the page's
 * policy is in the module that did not load; only a caller on this machine is shown the finding
 * (`callerLocality`), and a peer gets the page a production visitor gets for a 500.
 */
export function failedPageRoutes(findings: readonly Finding[]): readonly Route[] {
  const routes = new Map<string, Route>();
  for (const finding of findings) {
    const file = pageOf(finding);
    if (file === undefined) continue;
    const { path } = routePathFromFile(file);
    if (routes.has(path) || routeFor(path) !== undefined) continue;
    routes.set(path, {
      method: 'GET',
      path,
      meta: { name: file, auth: 'public' },
      handler: () => {
        throw new PageNotLoadedError(finding);
      },
    });
  }
  return [...routes.values()];
}
