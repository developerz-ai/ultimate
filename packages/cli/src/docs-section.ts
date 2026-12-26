// `x docs Upgrading` and `x docs Upgrading#<anchor>` — a wiki page or one section, answered whole.
// A search hit carries a capped excerpt; an agent told to read the guide needs the guide, not five
// other topics that happened to match the word.

// why: read actual directory entries for case-sensitive filenames, matching the wiki index.
import { readdir } from 'node:fs/promises';
// why: Bun ships no path module; the page is joined onto the wiki directory the CLI resolved.
import { join } from 'node:path';
import { isErrorCodesPage, wikiSection } from '@ultimat3/manifest';
import type { WikiSource } from './docs-sources';
import { msg } from './messages';
import type { CommandResult } from './output';

/**
 * `Page` or `wiki.Page`, optionally followed by `#anchor`. The page is a safe file stem with no
 * slashes or dots, so the topic can only name a file directly inside the wiki directory.
 */
const WIKI_TOPIC = /^(?:wiki\.)?([A-Za-z0-9][A-Za-z0-9-]*)(?:#([^\s#/]+))?$/;

export interface WikiTopic {
  readonly page: string;
  readonly anchor: string;
}

export function parseWikiTopic(query: string): WikiTopic | undefined {
  const match = WIKI_TOPIC.exec(query);
  if (match === null || match[1] === undefined) return undefined;
  return { page: match[1], anchor: match[2] ?? '' };
}

/**
 * The section, or the whole page when the anchor is empty. `undefined` when the page or the anchor
 * is not in this install — the caller then answers as for any question, so a bare word naming no
 * page and a stale anchor both still end in a search.
 */
export async function sectionResult(
  wiki: WikiSource,
  topic: WikiTopic,
  query: string,
): Promise<CommandResult | undefined> {
  if (isErrorCodesPage(topic.page)) return undefined;
  const wholePage = topic.anchor === '';
  const name = `${topic.page}.md`;
  if (wholePage) {
    const names = await readdir(wiki.dir).catch(() => undefined);
    if (!names?.includes(name)) return undefined;
  }
  const file = Bun.file(join(wiki.dir, name));
  if (!(await file.exists())) return undefined;
  const markdown = await file.text();
  const text = wholePage ? markdown.trim() : wikiSection(markdown, topic.anchor);
  if (text === undefined) return undefined;
  const id = wholePage ? `wiki.${topic.page}` : `wiki.${topic.page}#${topic.anchor}`;
  const source = `${wiki.relative}/${name}`;
  const lines = text.split('\n').map((line) => `  ${line}`);
  return {
    ok: true,
    command: 'docs',
    summary: msg('cli.docs.found', { count: 1, query }),
    // Keep the named topic's source header for either spelling of a whole page.
    lines: wholePage ? [`  ${id}  @ultimat3/cli/${source}`, '', ...lines] : lines,
    data: {
      matches: [
        {
          topic: id,
          package: '@ultimat3/cli',
          version: wiki.version,
          kind: 'guide',
          title: text.split('\n')[0]?.replace(/^#+\s*/, '') ?? '',
          text,
          symbols: [],
          source,
          matched: [],
          score: 0,
        },
      ],
      suggestions: [],
      query,
    },
  };
}
