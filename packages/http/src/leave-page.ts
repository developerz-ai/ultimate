// The page between a form of ours and another origin (`form-leave.ts`): it leads on by itself, by a
// refresh, and says where, with a link for a browser that does not follow one. No script: it exists
// for a page that has none. In the request's own language, as the production error page is.

import { escapeHtml } from '@ultimat3/core';
import { t } from '@ultimat3/i18n';
import { OVERLAY_STYLE } from './overlay-style';
import { html } from './response';

interface LeaveDocument {
  readonly locale: string;
  readonly title: string;
  readonly body: string;
  readonly href: string;
  readonly action: string;
  /** Lead on at once. Off on the page that has nowhere to lead. */
  readonly refresh: boolean;
}

const render = ({ locale, title, body, href, action, refresh }: LeaveDocument): string =>
  `<!doctype html>
<html lang="${escapeHtml(locale)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">${
    refresh ? `\n<meta http-equiv="refresh" content="0;url=${escapeHtml(href)}">` : ''
  }
<title>${escapeHtml(title)}</title>
<style>${OVERLAY_STYLE}</style>
</head>
<body>
<main>
  <section class="card">
    <h1 class="plain">${escapeHtml(title)}</h1>
    <p class="lede">${escapeHtml(body)}</p>
    <p><a href="${escapeHtml(href)}">${escapeHtml(action)}</a></p>
  </section>
</main>
</body>
</html>`;

/**
 * The target can hold the code or state of a sign-in: kept by nobody, and not told to the other
 * origin as a referrer beyond what the address it is given says itself.
 */
const quiet = (headers?: Headers): Headers => {
  const out = new Headers(headers);
  out.set('cache-control', 'no-store');
  out.set('referrer-policy', 'no-referrer');
  return out;
};

/** `target` names the host as the browser will read it: an internationalised one in its ASCII form. */
export const leavePage = (target: URL, locale: string, headers?: Headers): Response =>
  html(
    render({
      locale,
      title: t('leave.title', { host: target.host }),
      body: t('leave.body'),
      href: target.href,
      action: t('leave.action', { host: target.host }),
      refresh: true,
    }),
    { headers: quiet(headers) },
  );

/** Nothing left to lead to: the minute is over, or nobody sent a form. `410`, and a link to `home`. */
export const leaveOverPage = (locale: string, home: string): Response =>
  html(
    render({
      locale,
      title: t('leave.over.title'),
      body: t('leave.over.body'),
      href: home,
      action: t('leave.over.action'),
      refresh: false,
    }),
    { status: 410, headers: quiet() },
  );
