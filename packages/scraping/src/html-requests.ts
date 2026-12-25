// The subresource requests a document would make, read out of its markup. The offline drivers
// have no network stack, so this is how they still exercise interception: an `<img>` pointing at
// a host `allowHosts` does not list produces the same refused network entry offline that a real
// browser produces on the wire.

import type { HtmlDocument } from './html-document';
import { htmlDocument } from './html-document';
import type { ResourceType } from './rings';

export interface MarkupRequest {
  readonly url: string;
  readonly resourceType: ResourceType;
}

/** Tag, attribute and the type a browser would classify it as. `<a href>` is not a request. */
const SOURCES: readonly (readonly [string, string, ResourceType])[] = [
  ['img', 'src', 'image'],
  ['script', 'src', 'script'],
  ['link', 'href', 'stylesheet'],
  ['iframe', 'src', 'document'],
  ['source', 'src', 'media'],
  ['video', 'src', 'media'],
  ['audio', 'src', 'media'],
];

/**
 * What an address in the page is relative to: the first `<base href>`, else the page's own URL. A
 * link on a page that declares one leads somewhere else without it.
 */
const baseOf = (document: HtmlDocument, url: string): string => {
  const written = document.entries.find(({ node }) => node.tag === 'base' && node.attrs['href']);
  return URL.parse(written?.node.attrs['href'] ?? '', url)?.href ?? url;
};

export const markupBase = (html: string, url: string): string => baseOf(htmlDocument(html), url);

export function markupRequests(html: string, url: string): readonly MarkupRequest[] {
  const document = htmlDocument(html);
  const base = baseOf(document, url);
  const requests: MarkupRequest[] = [];
  for (const [tag, attribute, resourceType] of SOURCES) {
    for (const { node } of document.entries) {
      if (node.tag !== tag) continue;
      const raw = node.attrs[attribute];
      if (raw === undefined || raw === '') continue;
      // `<link>` covers icons, preloads and manifests too; only a stylesheet is a stylesheet.
      if (tag === 'link' && (node.attrs['rel'] ?? '') !== 'stylesheet') continue;
      const address = URL.parse(raw, base);
      // A specifier no URL parser accepts is not a request any browser would make either.
      if (address !== null) requests.push({ url: address.href, resourceType });
    }
  }
  return requests;
}
