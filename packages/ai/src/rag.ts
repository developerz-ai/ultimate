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

/**
 * Token-aware chunker. Splits on paragraph, then sentence, then hard-wraps — so a chunk
 * boundary lands at a meaning boundary whenever one is available within the budget.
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
  const units = splitUnits(input.text, size);
  const chunks: Chunk[] = [];
  let buffer: string[] = [];
  // Measured on the JOINED text, the string a chunk is: units are joined by a space, and forty
  // one-token sentences summed to 8 are a ten-token chunk.
  const over = (unit: string): boolean =>
    buffer.length > 0 && estimateChunkTokens([...buffer, unit].join(' ')) > size;

  const flush = (): void => {
    if (buffer.length === 0) return;
    const text = buffer.join(' ').trim();
    if (text !== '') {
      chunks.push({
        id: `${input.id}#${chunks.length}`,
        text,
        tokens: estimateChunkTokens(text),
        // Written AFTER the spread: `source` is the framework's stamp, and `indexDocument` prunes by
        // it — a caller's own `source` replaced it, and a re-index pruned the wrong rows or none.
        metadata: { ...(input.metadata ?? {}), source: input.id },
      });
    }
    // Carry the tail forward as the overlap for the next chunk — at most every unit BUT THE
    // FIRST. Walking back to index 0 re-seeded the next buffer with everything just flushed, so
    // a single unit whose own size exceeds `overlap` became the whole of the next chunk, and the
    // next, and the next: a ~1,000-token document indexed as nine chunks of the same sentence.
    // The wrap above bounds a unit; this bounds the loop, and both are needed.
    const carried: string[] = [];
    let carriedTokens = 0;
    for (let i = buffer.length - 1; i >= 1 && carriedTokens < overlap; i -= 1) {
      const unit = buffer[i] ?? '';
      carried.unshift(unit);
      carriedTokens += estimateChunkTokens(unit);
    }
    buffer = carried;
  };

  for (const unit of units) {
    if (over(unit)) flush();
    // The carried overlap yields to the unit, oldest first: a carry the unit does not fit beside
    // made a chunk past `size` — the one promise this function makes.
    while (over(unit)) buffer.shift();
    buffer.push(unit);
  }
  flush();
  // The final flush leaves the overlap tail in the buffer; it is already covered.
  return chunks;
}

function splitUnits(text: string, size: number): readonly string[] {
  const units: string[] = [];
  for (const paragraph of text.split(/\n{2,}/)) {
    const trimmed = paragraph.trim();
    if (trimmed === '') continue;
    // Sentence split that keeps the terminator attached.
    const sentences = trimmed.match(/[^.!?]+[.!?]*\s*/g) ?? [trimmed];
    for (const sentence of sentences) {
      const s = sentence.trim();
      if (s !== '') units.push(...hardWrap(s, size));
    }
  }
  return units;
}

/**
 * The third split the header promises, and the one that was missing: a unit no larger than the
 * budget. Neither split above can guarantee it — a base64 blob, a minified line, a CJK paragraph
 * this splitter's `[.!?]` alphabet cannot see and a legal 400-word sentence all survive both — and
 * an oversized unit is a chunk the size check can never flush, because the check only fires when
 * something is ALREADY in the buffer.
 *
 * Word boundaries first, so a chunk edge still lands at a meaning boundary when one exists within
 * the budget; a run with no boundary in it is cut mid-word, because the alternative is no boundary
 * at all.
 */
function hardWrap(unit: string, size: number): readonly string[] {
  if (estimateChunkTokens(unit) <= size) return [unit];
  const pieces: string[] = [];
  let piece = '';
  const flushPiece = (): void => {
    if (piece !== '') pieces.push(piece);
    piece = '';
  };
  for (const word of unit.split(/\s+/)) {
    if (word === '') continue;
    const candidate = piece === '' ? word : `${piece} ${word}`;
    if (estimateChunkTokens(candidate) <= size) {
      piece = candidate;
      continue;
    }
    flushPiece();
    if (estimateChunkTokens(word) <= size) {
      piece = word;
      continue;
    }
    pieces.push(...cutToBudget(word, size));
  }
  flushPiece();
  return pieces;
}

/**
 * One word longer than the whole budget, cut into pieces that fit. The estimator is linear in
 * length, so the ratio over what is left gives the cut point directly — `Math.max(1, …)` is what
 * keeps a pathological ratio from producing a zero-width cut and a loop that never advances.
 */
function cutToBudget(run: string, size: number): readonly string[] {
  const pieces: string[] = [];
  let rest = run;
  while (rest !== '') {
    const fit = Math.max(1, Math.floor((rest.length * size) / estimateChunkTokens(rest)));
    // A one-unit budget facing a surrogate pair takes the pair: half of it is no text to embed.
    const piece = cutText(rest, fit) || rest.slice(0, 2);
    pieces.push(piece);
    rest = rest.slice(piece.length);
  }
  return pieces;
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
