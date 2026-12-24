// A route file where no scan looks: `apps/web/bookings/page.tsx`, or a Next-style `api/x/route.ts`
// with an exported `GET`. Nothing imports either, so `tsc` and the gate are green and the URL is a
// 404 that names no file. A warning on `main` (`x dev` prints it), under `registerRoute()`'s code.

// why: a synchronous file probe, and Bun.file answers one only asynchronously.
import { existsSync } from 'node:fs';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { errorDocsUrl } from '@ultimat3/core';
import { surfaceOf } from '@ultimat3/render';
import { commentSafe } from './comment-safe';
import type { Finding } from './output';
import { hasPathSegment } from './path-segments';
import { toPosix } from './posix-path';
import { quoteArg } from './shell-quote';

const CODE = 'X_ROUTE_FILE_INVALID';
const DEFINES_ROUTE = /\bdefineRoute\s*\(/;
const FROM_RENDER = /from\s+['"]@ultimat3\/render['"]/;
const HTTP_EXPORT = /^export\s+(?:async\s+)?(?:function|const)\s+(GET|POST|PUT|PATCH|DELETE)\b/m;
/** Directories another framework keeps pages in: dropped from the URL the file was meant to have. */
const BORROWED_ROOT = new Set(['api', 'shared', 'pages', 'routes', 'src']);

/** `apps/web/pages/bookings/[id].tsx` → `apps/web/app/bookings/[id]/page.tsx`. */
function targetOf(path: string): string {
  const [, workspace = '', ...rest] = path.split('/');
  const name = (rest.at(-1) ?? '').replace(/\.[cm]?tsx?$/, '');
  const inner = rest.slice(BORROWED_ROOT.has(rest[0] ?? '') ? 1 : 0, -1);
  const own = name === 'page' || name === 'index' || name === 'route' ? [] : [name];
  return ['apps', workspace, 'app', ...inner, ...own, 'page.tsx'].join('/');
}

const finding = (at: string, cause: string, fix: string): Finding => ({
  code: CODE,
  cause,
  fix,
  docs: errorDocsUrl(CODE),
  at,
});

function pageFinding(root: string, path: string): Finding {
  const target = targetOf(path);
  const directory = target.slice(0, target.lastIndexOf('/'));
  return finding(
    path,
    `${path} calls defineRoute() outside site/ and app/, where no scan reads it: its URL is a 404`,
    existsSync(join(root, target))
      ? `edit ${commentSafe(target)} — it already answers that URL: move what ${commentSafe(path)} adds into it, then delete ${commentSafe(path)}`
      : `mkdir -p ${quoteArg(directory)} && mv -n ${quoteArg(path)} ${quoteArg(target)}   # site/ instead of app/ for a public page; its relative imports move with it`,
  );
}

const handlerFinding = (path: string, method: string): Finding =>
  finding(
    path,
    `${path} exports ${method}, and no file is an HTTP handler here: nothing imports it, so its URL is a 404`,
    method === 'GET'
      ? `x g query <name> --feature <slice>   # it is served under /api; then delete ${commentSafe(path)}`
      : `x g action <name> --feature <slice>   # it is served under /api; then delete ${commentSafe(path)}`,
  );

/** One finding per route file no scan reads, in path order. Reads only files that could be one. */
export async function misplacedRouteFindings(root: string): Promise<readonly Finding[]> {
  if (!existsSync(join(root, 'apps'))) return [];
  const found: Finding[] = [];
  for await (const entry of new Bun.Glob('apps/*/**/*.{ts,tsx}').scan({ cwd: root })) {
    const path = toPosix(entry);
    if (hasPathSegment(path, 'node_modules') || path.includes('.test.')) continue;
    const surface = surfaceOf(path);
    const page = surface === 'site' || surface === 'app';
    // Inside a page surface a misnamed page is the scan's own finding; only a handler hides there.
    if (page && !/\/route\.tsx?$/.test(path)) continue;
    const source = await Bun.file(join(root, path)).text();
    const method = HTTP_EXPORT.exec(source)?.[1];
    if (!page && DEFINES_ROUTE.test(source) && FROM_RENDER.test(source)) {
      found.push(pageFinding(root, path));
    } else if (method !== undefined && (surface === 'api' || /\/route\.tsx?$/.test(path))) {
      found.push(handlerFinding(path, method));
    }
  }
  return found.sort((a, b) => ((a.at ?? '') < (b.at ?? '') ? -1 : 1));
}

/** The same, as lines of advice for a step's `warnings`. */
export async function misplacedRouteWarnings(root: string): Promise<readonly string[]> {
  return (await misplacedRouteFindings(root)).map(
    (one) => `${one.code} ${one.cause} — fix: ${one.fix}`,
  );
}
