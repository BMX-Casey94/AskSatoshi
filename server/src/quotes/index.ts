/**
 * Verified Satoshi quote search. Every record here has passed `filterAuthenticRecords`,
 * so the index only ever returns Satoshi's own words with a citable source.
 *
 * Two retrieval paths are combined deliberately:
 * - MiniSearch BM25 over title and body, which ranks by term rarity and tolerates typos;
 * - an exact case-insensitive substring scan, which catches the punctuation-heavy and
 *   short-common-word phrases BM25 cannot rank ("If you don't believe me", "21,000,000").
 *
 * Browsing (an empty query) never touches the search engine: it returns a stable,
 * human-meaningful order — curated quotes, then the whitepaper Abstract through to
 * section 12, then posts and e-mails newest-first.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import MiniSearch from 'minisearch';
import {
  filterAuthenticRecords,
  type QuoteKind,
  type QuoteKindFilter,
  type RawArchiveDoc,
  type VerifiedQuoteRecord,
} from './authenticity.js';

export type { QuoteKind, QuoteKindFilter, RawArchiveDoc, VerifiedQuoteRecord } from './authenticity.js';

export interface QuoteSearchItem extends VerifiedQuoteRecord {
  excerpt: string;
}

export interface QuoteSearchResult {
  total: number;
  hasMore: boolean;
  items: QuoteSearchItem[];
}

export interface QuoteSearchOptions {
  q?: string;
  kind?: QuoteKindFilter;
  limit?: number;
  offset?: number;
}

const DEFAULT_LIMIT = 15;
const DEFAULT_OFFSET = 0;
const MIN_LIMIT = 1;
const MAX_LIMIT = 30;
const MIN_OFFSET = 0;
const MAX_OFFSET = 1000;
const MAX_EXCERPT_CHARS = 220;

/** Scoring weights, kept named so the ranking is auditable rather than magic numbers. */
const TITLE_EXACT_BONUS = 60;
const TEXT_EXACT_BONUS = 40;
const KIND_TIE_BREAK: Partial<Record<QuoteKind, number>> = { quote: 3, whitepaper: 2 };

/** The whitepaper's own section order; Abstract first, then sections 1 to 12. */
const WHITEPAPER_ORDER = new Map<string, number>([
  ['whitepaper-abstract', 0],
  ...Array.from({ length: 12 }, (_unused, i): [string, number] => [`whitepaper-${i + 1}`, i + 1]),
]);

/** Leading ellipsis when an excerpt starts mid-document, trailing when it ends mid-document. */
const ELLIPSIS = '…';

/** Clamp a caller-supplied integer into range, falling back when it is absent or unusable. */
function normaliseInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/** How far the window may grow to land on a word boundary before a hard cut is preferred. */
const BOUNDARY_TOLERANCE = 24;

/**
 * Word-boundary window around `index`, clamped to the text. Cutting mid-word reads as a
 * typo in the UI, so the edges snap to the nearest space — but only within
 * `BOUNDARY_TOLERANCE`, because a long unbroken token (a url, a code fragment) would
 * otherwise drag the window far enough to push the match itself out of view.
 */
function windowAround(text: string, index: number, maxLen: number): { start: number; end: number } {
  if (text.length <= maxLen) return { start: 0, end: text.length };

  const half = Math.floor(maxLen / 2);
  const start = Math.max(0, Math.min(index - half, text.length - maxLen));
  const end = Math.min(text.length, start + maxLen);

  let snappedStart = start;
  let snappedEnd = end;

  if (start > 0) {
    const space = text.indexOf(' ', start);
    if (space !== -1 && space - start <= BOUNDARY_TOLERANCE) snappedStart = space + 1;
  }
  if (end < text.length) {
    const space = text.lastIndexOf(' ', end);
    if (space !== -1 && end - space <= BOUNDARY_TOLERANCE) snappedEnd = space;
  }

  // Never return an inverted or empty window: fall back to the unsnapped bounds.
  if (snappedEnd <= snappedStart) return { start, end };
  return { start: snappedStart, end: snappedEnd };
}

/** The first query word long enough to be worth centring on when the full phrase misses. */
function firstUsableWord(query: string): string | undefined {
  return query
    .split(/\s+/)
    .map((word) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
    .find((word) => word.length >= 3);
}

/**
 * A display excerpt centred on the first match, at most `maxLen` characters including
 * any ellipsis. The stored `text` keeps its newlines for speech; the excerpt is
 * flattened to a single line because it renders in a one-line list row.
 */
export function buildExcerpt(text: string, query: string, maxLen = MAX_EXCERPT_CHARS): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= maxLen) return flat;

  const needle = query.trim().toLowerCase();
  const word = firstUsableWord(query)?.toLowerCase();
  const candidates = [needle, word].filter((c): c is string => Boolean(c));

  const haystack = flat.toLowerCase();
  let index = -1;
  for (const candidate of candidates) {
    index = haystack.indexOf(candidate);
    if (index !== -1) break;
  }
  // No match in the body (a title-only hit): show the opening of the document instead.
  if (index === -1) index = 0;

  // Reserve room for the ellipses so the returned string never exceeds maxLen: the
  // client lays the excerpt out in a fixed-height row, and an overflow of even one
  // character reflows the list.
  const windowLen = Math.max(1, maxLen - 2);
  const { start, end } = windowAround(flat, index, windowLen);
  const prefix = start > 0 ? ELLIPSIS : '';
  const suffix = end < flat.length ? ELLIPSIS : '';
  return `${prefix}${flat.slice(start, end).trim()}${suffix}`;
}

function compareWhitepaper(a: VerifiedQuoteRecord, b: VerifiedQuoteRecord): number {
  const ai = WHITEPAPER_ORDER.get(a.id) ?? Number.MAX_SAFE_INTEGER;
  const bi = WHITEPAPER_ORDER.get(b.id) ?? Number.MAX_SAFE_INTEGER;
  if (ai !== bi) return ai - bi;
  return a.id.localeCompare(b.id);
}

/** ISO strings sort correctly as strings; unparseable dates sort last rather than throwing. */
function compareNewestFirst(a: VerifiedQuoteRecord, b: VerifiedQuoteRecord): number {
  if (a.date !== b.date) return a.date < b.date ? 1 : -1;
  return a.id.localeCompare(b.id);
}

export class SatoshiQuoteIndex {
  readonly size: number;

  private readonly mini: MiniSearch<VerifiedQuoteRecord>;
  private readonly byId = new Map<string, VerifiedQuoteRecord>();
  private readonly quotes: VerifiedQuoteRecord[];
  private readonly whitepaper: VerifiedQuoteRecord[];
  private readonly postsAndEmails: VerifiedQuoteRecord[];
  private readonly posts: VerifiedQuoteRecord[];
  private readonly emails: VerifiedQuoteRecord[];
  private readonly allRecords: VerifiedQuoteRecord[];
  /** Lowercased copies, computed once: the substring scan runs on every search. */
  private readonly lowerTitle = new Map<string, string>();
  private readonly lowerText = new Map<string, string>();

  constructor(records: VerifiedQuoteRecord[]) {
    this.size = records.length;
    for (const record of records) {
      this.byId.set(record.id, record);
      this.lowerTitle.set(record.id, record.title.toLowerCase());
      this.lowerText.set(record.id, record.text.toLowerCase());
    }

    // Browse arrays are built once, in their natural order, so an empty query is a slice
    // rather than a sort per request.
    this.allRecords = records;
    this.quotes = records.filter((r) => r.kind === 'quote');
    this.whitepaper = records.filter((r) => r.kind === 'whitepaper').sort(compareWhitepaper);
    this.postsAndEmails = records.filter((r) => r.kind === 'post' || r.kind === 'email').sort(compareNewestFirst);
    this.posts = this.postsAndEmails.filter((r) => r.kind === 'post');
    this.emails = this.postsAndEmails.filter((r) => r.kind === 'email');

    this.mini = new MiniSearch<VerifiedQuoteRecord>({
      fields: ['title', 'text'],
      storeFields: ['id'],
      searchOptions: { boost: { title: 3 }, prefix: true, fuzzy: 0.1 },
    });
    this.mini.addAll(records);
  }

  search(opts: QuoteSearchOptions = {}): QuoteSearchResult {
    const query = (opts.q ?? '').trim();
    const kind = opts.kind ?? 'all';
    // The router validates these, but the class is also used directly (tests, future
    // callers), and a negative slice index would silently return from the end.
    const limit = normaliseInt(opts.limit, DEFAULT_LIMIT, MIN_LIMIT, MAX_LIMIT);
    const offset = normaliseInt(opts.offset, DEFAULT_OFFSET, MIN_OFFSET, MAX_OFFSET);

    const ordered = query === '' ? this.browse(kind) : this.rank(query, kind);
    const items = ordered.slice(offset, offset + limit).map((record) => ({
      ...record,
      excerpt: buildExcerpt(record.text, query),
    }));

    return { total: ordered.length, hasMore: offset + items.length < ordered.length, items };
  }

  /** The default, query-free ordering for a category. */
  private browse(kind: QuoteKindFilter): VerifiedQuoteRecord[] {
    if (kind === 'whitepaper') return this.whitepaper;
    if (kind === 'quote') return this.quotes;
    if (kind === 'post') return this.posts;
    if (kind === 'email') return this.emails;
    return [...this.quotes, ...this.whitepaper, ...this.postsAndEmails];
  }

  /**
   * Score every candidate, then sort. The exact-substring scan catches phrases BM25
   * cannot rank — a short common-word phrase, or one whose punctuation tokenises away —
   * which is why it is scored alongside the BM25 hits rather than only supplementing them.
   *
   * Ordering is two-tier, and deliberately so. BM25 scores are unbounded and scale with
   * corpus size, so a document that merely shares the query's common words ("believe",
   * "me") can outscore the one containing the phrase verbatim by more than any fixed
   * bonus can recover. Documents containing the exact phrase therefore rank above
   * documents that do not; the documented additive score (BM25 plus the title, text and
   * kind bonuses) orders results within each tier.
   */
  private rank(query: string, kind: QuoteKindFilter): VerifiedQuoteRecord[] {
    const filtered = kind === 'all' ? this.allRecords : this.allRecords.filter((r) => r.kind === kind);
    if (filtered.length === 0) return [];

    const needle = query.toLowerCase();
    const scores = new Map<string, number>();

    const add = (id: string, score: number) => {
      scores.set(id, (scores.get(id) ?? 0) + score);
    };

    for (const hit of this.mini.search(query)) add(String(hit.id), hit.score);

    const exact = new Set<string>();
    for (const record of filtered) {
      const titleHit = this.lowerTitle.get(record.id)?.includes(needle) ?? false;
      const textHit = this.lowerText.get(record.id)?.includes(needle) ?? false;
      let score = 0;
      if (titleHit) score += TITLE_EXACT_BONUS;
      if (textHit) score += TEXT_EXACT_BONUS;
      if (titleHit || textHit) exact.add(record.id);
      if (score > 0) add(record.id, score);
    }

    // A category bonus only nudges records that already matched something. Applying it
    // unconditionally would give every record a positive score, so a query matching
    // nothing would return the whole category.
    if (kind === 'all') {
      for (const id of scores.keys()) {
        const record = this.byId.get(id);
        if (record) scores.set(id, (scores.get(id) ?? 0) + (KIND_TIE_BREAK[record.kind] ?? 0));
      }
    }

    const allowed = new Set(filtered.map((record) => record.id));
    return [...scores.entries()]
      .filter(([id, score]) => score > 0 && allowed.has(id))
      .map(([id, score]) => ({ record: this.byId.get(id)!, score, exact: exact.has(id) }))
      .sort((a, b) => {
        if (a.exact !== b.exact) return a.exact ? -1 : 1;
        if (b.score !== a.score) return b.score - a.score;
        return a.record.id.localeCompare(b.record.id);
      })
      .map((entry) => entry.record);
  }
}

interface ArchiveFile {
  documents?: RawArchiveDoc[];
}

/**
 * Parse one archive file's contents. Kept separate from the read so the `readFileSync`
 * calls stay inside `loadQuoteIndex`, beside the literal `join()` expressions that
 * Vercel's file tracer resolves.
 */
function parseDocuments(raw: string, label: string): RawArchiveDoc[] {
  try {
    const parsed = JSON.parse(raw) as ArchiveFile;
    if (!Array.isArray(parsed.documents)) {
      console.warn(`[quotes] ${label} has no documents array — quote finder will be partial.`);
      return [];
    }
    return parsed.documents;
  } catch (err) {
    console.warn(`[quotes] failed to parse ${label}:`, err instanceof Error ? err.message : err);
    return [];
  }
}

/**
 * Load the pinned archives and build the index.
 *
 * The default branches construct their paths with literal
 * `join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', …)` expressions and
 * read them here rather than in a helper: that pairing is the shape Vercel's file tracer
 * (@vercel/nft) resolves statically, and a path handed to a helper as an argument is
 * opaque to it — the JSON would be missing from the deployed function bundle.
 *
 * A missing or corrupt file degrades the quote finder (with a warning) instead of
 * throwing, because this runs during server boot and must never stop the server.
 */
export function loadQuoteIndex(paths?: { corpusPath?: string; whitepaperPath?: string }): SatoshiQuoteIndex {
  let corpusPath: string;
  let whitepaperPath: string;

  if (paths?.corpusPath) {
    corpusPath = paths.corpusPath;
  } else {
    corpusPath = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'satoshi-corpus.json');
  }

  if (paths?.whitepaperPath) {
    whitepaperPath = paths.whitepaperPath;
  } else {
    whitepaperPath = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'satoshi-whitepaper.json');
  }

  const raw: RawArchiveDoc[] = [];

  if (!existsSync(corpusPath)) {
    console.warn(`[quotes] satoshi corpus not found at ${corpusPath} — quote finder will be partial.`);
  } else {
    try {
      raw.push(...parseDocuments(readFileSync(corpusPath, 'utf8'), 'satoshi corpus'));
    } catch (err) {
      console.warn('[quotes] failed to read satoshi corpus:', err instanceof Error ? err.message : err);
    }
  }

  if (!existsSync(whitepaperPath)) {
    console.warn(`[quotes] whitepaper not found at ${whitepaperPath} — quote finder will be partial.`);
  } else {
    try {
      raw.push(...parseDocuments(readFileSync(whitepaperPath, 'utf8'), 'whitepaper'));
    } catch (err) {
      console.warn('[quotes] failed to read whitepaper:', err instanceof Error ? err.message : err);
    }
  }

  const index = new SatoshiQuoteIndex(filterAuthenticRecords(raw));
  console.log(`[quotes] loaded ${index.size} verified Satoshi records`);
  return index;
}
