// The retrieval pipeline: chunk → embed → retrieve → rerank → assemble under a token budget.
//
// The budget is the point. Retrieval that returns "the top 20 chunks" and lets the caller
// discover at request time that they don't fit is a truncation bug waiting to happen; the
// assembler fills to a declared ceiling and reports what it dropped.

import { cutText, finiteCount, finiteOption } from '@ultimat3/core';
import type { Embedder } from './embeddings';
import { embedBatched, embedOne } from './embeddings';
import { neutraliseFences } from './prompt-fence';
import { estimateTextTokens as estimateChunkTokens } from './provider';
import type { SearchHit, VectorStore } from './vector';

export interface Chunk {
  readonly id: string;
  readonly text: string;
  readonly tokens: number;
  readonly metadata: Readonly<Record<string, string>>;
}

export interface ChunkInput {
  readonly id: string;
  readonly text: string;
  readonly metadata?: Readonly<Record<string, string>>;
  /** Target chunk size in tokens. */
  readonly size?: number;
  /** Overlap in tokens. Without it a fact split across a boundary is retrievable by neither. */
  readonly overlap?: number;
}

/** A stretch of the source text, end exclusive: every step below moves these, never a copy. */
interface Span {
  readonly start: number;
  readonly end: number;
}

/**
 * Token-aware chunker. Splits on paragraph, then sentence, then hard-wraps — so a chunk
 * boundary lands at a meaning boundary whenever one is available within the budget.
 *
 * A chunk is a SLICE of `input.text`: in order, the chunks are the text unchanged, less only the
 * whitespace at a chunk's edge. Splitting to strings and joining them with a space indexed text
 * nobody wrote: `$19. 99` for a price, `docs. example. com` for a link.
 */
export function chunkDocument(input: ChunkInput): readonly Chunk[] {
  // Floored at one token: `size: 0` makes every comparison below meaningless and the wrap's cut
  // point zero-width, which is a loop that never advances rather than a chunker that produces
  // nothing. A budget under one token is not a budget.
  //
  // The floor is not a SCREEN, and that is a separate line for a separate reason: `Math.max` and
  // `Math.floor` both propagate a `NaN`, so `size: NaN` walked past both, made `<= size` false at
  // every cut point and put `cutToBudget` in a loop with no exit — measured, a SYNCHRONOUS spin
  // past every `AbortSignal`, on a worker's only thread. `finiteOption` and not `finiteCount`,
  // because the `Math.floor` above is a deliberate acceptance of a fractional budget.
  const size = Math.max(1, Math.floor(finiteOption('chunk', 'size', input.size ?? 512)));
  const overlap = Math.min(finiteOption('chunk', 'overlap', input.overlap ?? 64), size - 1);
  const { text } = input;
  const units = [...splitUnits(text, size)];
  const chunks: Chunk[] = [];
  /** Units `first` to `last` with what stands between them: the string a chunk is. */
  const slice = (first: number, last: number): string =>
    text.slice(units[first]?.start, units[last]?.end);
  const over = (first: number, last: number): boolean =>
    estimateChunkTokens(slice(first, last)) > size;

  /** Writes units `first` to `last` as a chunk, and answers the unit the next one opens with. */
  const flush = (first: number, last: number): number => {
    const body = slice(first, last);
    chunks.push({
      id: `${input.id}#${chunks.length}`,
      text: body,
      tokens: estimateChunkTokens(body),
      // Written AFTER the spread: `source` is the framework's stamp, and `indexDocument` prunes by
      // it — a caller's own `source` replaced it, and a re-index pruned the wrong rows or none.
      metadata: { ...(input.metadata ?? {}), source: input.id },
    });
    // Carry the tail forward as the overlap for the next chunk — never the first unit, or a unit
    // longer than `overlap` is the whole of the next chunk too, and of the one after it.
    let from = last + 1;
    for (let carried = 0; from - 1 > first && carried < overlap; from -= 1) {
      carried += estimateChunkTokens(slice(from - 1, from - 1));
    }
    return from;
  };

  let from = 0;
  for (let unit = 0; unit < units.length; unit += 1) {
    if (from < unit && over(from, unit)) from = flush(from, unit - 1);
    // The carried overlap yields to the unit, oldest first: a carry the unit does not fit beside
    // made a chunk past `size` — the one promise this function makes.
    while (from < unit && over(from, unit)) from += 1;
  }
  // The last flush's answer is the overlap tail; it is already covered.
  if (units.length > 0) flush(from, units.length - 1);
  return chunks;
}

/**
 * Between two units: a blank line, CRLF or LF, or whitespace AFTER a sentence's terminator. A `.`, `!` or `?`
 * with no whitespace behind it ends nothing — it is a price, a version, a host name, an operator.
 */
const UNIT_GAP = /(?:\r?\n){2,}|(?<=[.!?])\s+/g;

function* splitUnits(text: string, size: number): Generator<Span> {
  let start = 0;
  for (const gap of text.matchAll(UNIT_GAP)) {
    yield* hardWrap(text, { start, end: gap.index }, size);
    start = gap.index + gap[0].length;
  }
  yield* hardWrap(text, { start, end: text.length }, size);
}

/**
 * The third split the header promises, and the one that was missing: a unit no larger than the
 * budget. Neither split above can guarantee it — a base64 blob, a minified line, a CJK paragraph
 * this splitter's `[.!?]` alphabet cannot see and a legal 400-word sentence all survive both — and
 * an oversized unit is a chunk the size check can never flush, because the check only fires when
 * something is ALREADY in the chunk.
 *
 * Word boundaries first, so a chunk edge still lands at a meaning boundary when one exists within
 * the budget; a run with no boundary in it is cut mid-word, because the alternative is no boundary
 * at all. A piece starts and ends on a word, so a blank stretch yields none.
 */
function* hardWrap(text: string, span: Span, size: number): Generator<Span> {
  const fits = (start: number, end: number): boolean =>
    estimateChunkTokens(text.slice(start, end)) <= size;
  let piece: Span | undefined;
  for (const word of text.slice(span.start, span.end).matchAll(/\S+/g)) {
    const start = span.start + word.index;
    const end = start + word[0].length;
    if (piece !== undefined && fits(piece.start, end)) {
      piece = { start: piece.start, end };
      continue;
    }
    if (piece !== undefined) yield piece;
    piece = fits(start, end) ? { start, end } : undefined;
    if (piece === undefined) yield* cutToBudget(text, { start, end }, size);
  }
  if (piece !== undefined) yield piece;
}

/**
 * One word longer than the whole budget, cut into pieces that fit. The estimator is linear in
 * length, so the ratio over what is left gives the cut point directly — `Math.max(1, …)` is what
 * keeps a pathological ratio from producing a zero-width cut and a loop that never advances.
 */
function* cutToBudget(text: string, word: Span, size: number): Generator<Span> {
  let { start } = word;
  while (start < word.end) {
    const rest = text.slice(start, word.end);
    const fit = Math.max(1, Math.floor((rest.length * size) / estimateChunkTokens(rest)));
    // A one-unit budget facing a surrogate pair takes the pair: half of it is no text to embed.
    const piece = cutText(rest, fit) || rest.slice(0, 2);
    yield { start, end: start + piece.length };
    start += piece.length;
  }
}

/**
 * Index a document: chunk, embed, upsert, prune. One call so no step is skipped by accident. The
 * prune is what re-indexing a SHORTER document needs: chunk ids are `<doc>#<n>`, so the upsert
 * overwrote the first chunks and left the old tail retrievable. Upsert first, prune after, so the
 * document is never absent from a search in between.
 */
export async function indexDocument(input: {
  readonly store: VectorStore;
  readonly embedder: Embedder;
  readonly document: ChunkInput;
}): Promise<readonly Chunk[]> {
  const chunks = chunkDocument(input.document);
  const vectors = await embedBatched(
    input.embedder,
    chunks.map((c) => c.text),
  );
  await input.store.upsert(
    chunks.map((c, index) => ({
      id: c.id,
      // The cast is sound because `embedBatched` refuses an embedder that answered fewer vectors
      // than it was given texts (`X_AI_EMBEDDER_INVALID`) — without that check this wrote
      // `undefined` and failed a layer later inside the store, naming nothing an author wrote.
      vector: vectors[index] as Float32Array,
      text: c.text,
      metadata: c.metadata,
    })),
  );
  // `source` is the chunker's own stamp (`chunkDocument()`), so only THIS document's rows are touched.
  await input.store.prune(
    { source: input.document.id },
    chunks.map((c) => c.id),
  );
  return chunks;
}

/** A reranker reorders candidates with a stronger (and slower) signal than retrieval. */
export interface Reranker {
  readonly name: string;
  rerank(input: {
    readonly query: string;
    readonly hits: readonly SearchHit[];
    readonly k: number;
  }): Promise<readonly SearchHit[]>;
}

/** Identity reranker — the honest default when no cross-encoder is configured. */
export const passthroughReranker: Reranker = {
  name: 'passthrough',
  rerank: async ({ hits, k }) => hits.slice(0, k),
};

export interface RetrieveInput {
  readonly store: VectorStore;
  readonly embedder: Embedder;
  readonly query: string;
  readonly k?: number;
  readonly filter?: Readonly<Record<string, string>>;
  readonly reranker?: Reranker;
}

/** Hybrid retrieval then rerank. Hybrid by default because pure vector loses on exact terms. */
export async function retrieve(input: RetrieveInput): Promise<readonly SearchHit[]> {
  // Screened here as well as in the store, so the refusal names the argument this caller wrote
  // rather than the `k * 3` it becomes: `k: NaN` retrieved nothing and reported a successful
  // retrieval of zero documents, which downstream is an answer given with no context at all.
  const k = finiteCount('retrieve', 'k', input.k ?? 8);
  const vector = await embedOne(input.embedder, input.query);
  const hits = await input.store.hybrid({
    query: input.query,
    vector,
    k: k * 3,
    ...(input.filter !== undefined ? { filter: input.filter } : {}),
  });
  const reranker = input.reranker ?? passthroughReranker;
  return reranker.rerank({ query: input.query, hits, k });
}

export interface AssembledContext {
  readonly text: string;
  readonly tokens: number;
  readonly used: readonly string[];
  /** Ids that did not fit. Reported, never silently dropped. */
  readonly dropped: readonly string[];
}

const BLOCK_OPEN = '<document id=';
const BLOCK_CLOSE = '</document>';

/**
 * One retrieved document, fenced and labelled with the id it came from. A bare separator was not
 * a boundary: it is a string a document can simply contain, and the assembled text lands in the
 * `user` message indistinguishable from the author's own instructions — while a tool RESULT
 * carries provenance and this carried none. So the fence is neutralised inside the payload, the
 * shape `cdata()` uses in `@ultimat3/seo`'s `xml.ts`: the marker is broken, never deleted, so the
 * model still reads every word the document actually said.
 *
 * Influence only, and deliberately not sold as more: the actor is `ctx.actor` and tool dispatch is
 * matched against `def.tools`, so retrieved text can persuade a model and can never authorise it.
 */
function documentBlock(id: string, text: string): string {
  const label = id.replaceAll('"', "'").replaceAll('>', ')').replaceAll('<', '(');
  // The closer through the one neutraliser `render` uses (any case, any whitespace, whatever
  // follows the name); the opener is broken here, because a forged label is this fence's alone.
  const body = neutraliseFences(text, ['document']).replaceAll(BLOCK_OPEN, '<\\document id=');
  return `${BLOCK_OPEN}"${label}">\n${body}\n${BLOCK_CLOSE}`;
}

/**
 * Fill a context window in rank order until the budget is reached. Skips oversized hits
 * rather than stopping, so one long chunk does not starve every shorter one behind it.
 */
export function assembleContext(input: {
  readonly hits: readonly SearchHit[];
  readonly maxTokens: number;
  /** Between BLOCKS, never inside one — the block fence is what separates documents. */
  readonly separator?: string;
}): AssembledContext {
  // The one bound in this function, and it carries no default — so nothing screened it: `tokens +
  // cost > NaN` is false for every hit, every document is accepted, and the ceiling that exists to
  // keep an assembled context inside the model's window stops existing while `dropped` stays empty.
  const maxTokens = finiteCount('assembleContext', 'maxTokens', input.maxTokens);
  const separator = input.separator ?? '\n\n';
  const separatorTokens = estimateChunkTokens(separator);
  const parts: string[] = [];
  const used: string[] = [];
  const dropped: string[] = [];
  let tokens = 0;

  for (const hit of input.hits) {
    const block = documentBlock(hit.id, hit.text);
    const cost = estimateChunkTokens(block) + (parts.length === 0 ? 0 : separatorTokens);
    if (tokens + cost > maxTokens) {
      dropped.push(hit.id);
      continue;
    }
    parts.push(block);
    used.push(hit.id);
    tokens += cost;
  }
  return { text: parts.join(separator), tokens, used, dropped };
}
