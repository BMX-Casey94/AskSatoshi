/**
 * Deterministic grounding for meta-questions about the BRC catalogue as a whole
 * ("What's the most recent BRC?", "How many BRCs are there?", "What BRC categories exist?").
 *
 * Lexical FTS cannot answer catalogue/ordering queries — searching "most recent BRC"
 * returns whichever individual spec happens to contain those words (e.g. BRC-65) and
 * causes the model to misreport the state of the specification index. Reading the
 * installed `bsv-aio-mcp` package's `reference/brc_index.json` directly keeps these
 * answers fast, exact, and automatically in sync with every package update.
 *
 * BRC numbers are NOT strictly chronological (e.g. BRC-269/270 were merged after
 * BRC-370). When `reference/brc_index.json` carries `added_at` timestamps, this module
 * ranks recency by `added_at` descending; when timestamps are absent, it states plainly
 * that chronological order is not recorded in the pinned index rather than guessing
 * from the highest number.
 */

import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Grounding } from './orchestrate.js';

export interface BrcIndexEntry {
  number: number;
  id: string;
  title: string;
  category: string;
  path: string;
  html_url?: string;
  /** ISO date/timestamp when the BRC file was first added to bsv-blockchain/BRCs. */
  addedAt?: string;
  /** ISO date/timestamp when the BRC file was last modified in bsv-blockchain/BRCs. */
  updatedAt?: string;
}

export interface BrcCatalogue {
  generated?: string;
  revision?: string;
  count: number;
  byCategory: Record<string, number>;
  brcs: BrcIndexEntry[];
}

const SPECIFIC_BRC_NUMBER = /\bbrc[-\s]?\d+\b/i;
const BRC_MENTION = /\bbrcs?\b|\bbitcoin\s+requests?\s+for\s+comment\b/i;
const CATALOGUE_CUE =
  /\b(most\s+recent|latest|newest|highest(?:[-\s]?numbered?)?|last(?:[-\s]?added)?|recently\s+added|how\s+many|total(?:\s+number)?|count|number\s+of|categor(?:y|ies)|catalogue|catalog|full\s+(?:list|index)|list\s+(?:all|the))\b/i;

/**
 * True for meta-questions about the BRC catalogue itself (latest/most recently added,
 * highest-numbered, counts, categories), and false for questions targeting a specific BRC.
 */
export function isBrcCatalogueQuestion(question: string): boolean {
  const q = question.trim();
  if (!q) return false;
  if (SPECIFIC_BRC_NUMBER.test(q)) return false;
  return BRC_MENTION.test(q) && CATALOGUE_CUE.test(q);
}

interface RawBrcIndex {
  generated?: unknown;
  revision?: unknown;
  count?: unknown;
  by_category?: unknown;
  brcs?: unknown;
}

function isoDate(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return /^\d{4}-\d{2}-\d{2}/.test(trimmed) ? trimmed : undefined;
}

function shortDate(iso: string): string {
  return iso.slice(0, 10);
}

export function parseBrcCatalogue(raw: unknown): BrcCatalogue | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as RawBrcIndex;
  if (!Array.isArray(obj.brcs)) return null;
  const brcs: BrcIndexEntry[] = [];
  for (const row of obj.brcs) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    if (typeof r.number !== 'number' || typeof r.title !== 'string' || typeof r.path !== 'string') continue;
    const id = typeof r.id === 'string' && r.id ? r.id : `BRC-${r.number}`;
    const category = typeof r.category === 'string' && r.category ? r.category : 'uncategorised';
    const htmlUrl =
      typeof r.html_url === 'string' && r.html_url.startsWith('https://')
        ? r.html_url
        : `https://github.com/bsv-blockchain/BRCs/blob/master/${r.path}`;
    const addedAt = isoDate(r.added_at ?? r.addedAt ?? r.created_at ?? r.merged_at);
    const updatedAt = isoDate(r.updated_at ?? r.updatedAt);
    brcs.push({ number: r.number, id, title: r.title, category, path: r.path, html_url: htmlUrl, addedAt, updatedAt });
  }
  if (brcs.length === 0) return null;

  const byCategory: Record<string, number> = {};
  if (obj.by_category && typeof obj.by_category === 'object' && !Array.isArray(obj.by_category)) {
    for (const [k, v] of Object.entries(obj.by_category as Record<string, unknown>)) {
      if (typeof v === 'number' && v > 0) byCategory[k] = v;
    }
  }
  if (Object.keys(byCategory).length === 0) {
    for (const b of brcs) byCategory[b.category] = (byCategory[b.category] ?? 0) + 1;
  }

  return {
    generated: typeof obj.generated === 'string' ? obj.generated : undefined,
    revision: typeof obj.revision === 'string' ? obj.revision : undefined,
    count: typeof obj.count === 'number' && obj.count > 0 ? obj.count : brcs.length,
    byCategory,
    brcs,
  };
}

let cachedCatalogue: BrcCatalogue | null | undefined;

/** Load the pinned BRC catalogue from the installed `bsv-aio-mcp` package (cached once). */
export function loadBrcCatalogue(): BrcCatalogue | null {
  if (cachedCatalogue !== undefined) return cachedCatalogue;
  try {
    const require = createRequire(import.meta.url);
    const pkgDir = dirname(require.resolve('bsv-aio-mcp/package.json'));
    const raw = JSON.parse(readFileSync(join(pkgDir, 'reference', 'brc_index.json'), 'utf8')) as unknown;
    cachedCatalogue = parseBrcCatalogue(raw);
  } catch {
    cachedCatalogue = null;
  }
  return cachedCatalogue;
}

/** Find categories explicitly referenced in the question (e.g. "latest wallet BRC"). */
function matchedCategories(question: string, categories: readonly string[]): string[] {
  const lower = question.toLowerCase();
  const hits: string[] = [];
  for (const cat of categories) {
    const stem = cat.toLowerCase().replace(/s$/, '');
    const spaced = stem.replace(/-/g, '[\\s-]');
    if (new RegExp(`\\b${spaced}s?\\b`, 'i').test(lower)) hits.push(cat);
  }
  return hits;
}

function compareByAddedDesc(a: BrcIndexEntry, b: BrcIndexEntry): number {
  const dateDiff = (b.addedAt ?? '').localeCompare(a.addedAt ?? '');
  return dateDiff !== 0 ? dateDiff : b.number - a.number;
}

/** Build a deterministic Grounding bundle from the pinned BRC index. */
export function buildBrcCatalogueGrounding(catalogue: BrcCatalogue, question: string): Grounding {
  const byNumber = [...catalogue.brcs].sort((a, b) => b.number - a.number);
  const highest = byNumber[0]!;
  const dated = catalogue.brcs.filter((b) => Boolean(b.addedAt)).sort(compareByAddedDesc);
  const hasAddedDates = dated.length > 0;

  const categoryList = Object.entries(catalogue.byCategory)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([cat, n]) => `${cat} (${n})`)
    .join(', ');

  const matched = matchedCategories(question, Object.keys(catalogue.byCategory));
  const categoryBlocks: string[] = [];
  const citationPool: BrcIndexEntry[] = [];
  for (const cat of matched) {
    const pool = hasAddedDates
      ? dated.filter((b) => b.category === cat).slice(0, 5)
      : byNumber.filter((b) => b.category === cat).slice(0, 5);
    if (pool.length === 0) continue;
    const heading = hasAddedDates
      ? `MOST RECENTLY ADDED BRCs IN CATEGORY "${cat}" (${catalogue.byCategory[cat] ?? pool.length} total):`
      : `HIGHEST-NUMBERED BRCs IN CATEGORY "${cat}" (${catalogue.byCategory[cat] ?? pool.length} total; addition dates not recorded):`;
    categoryBlocks.push(
      `${heading}\n` +
        pool
          .map((b) => `- ${b.id}: ${b.title}${b.addedAt ? ` (added ${shortDate(b.addedAt)})` : ''} (${b.path})`)
          .join('\n'),
    );
    citationPool.push(...pool.slice(0, 3));
  }

  const pinParts = [
    catalogue.generated ? `snapshot pinned ${catalogue.generated}` : null,
    catalogue.revision ? `commit ${catalogue.revision.slice(0, 7)}` : null,
  ].filter(Boolean);
  const pinLine = `Total BRCs in the pinned specification index: ${catalogue.count}${pinParts.length ? ` (${pinParts.join(', ')})` : ''}.`;

  const lines: string[] = ['BRC SPECIFICATION CATALOGUE — PINNED INDEX SUMMARY:', pinLine];

  if (hasAddedDates) {
    const recent = dated.slice(0, 10);
    const newest = recent[0]!;
    citationPool.push(...recent.slice(0, 5));
    lines.push(
      `Most recently added BRC in this snapshot: ${newest.id} — ${newest.title} (added ${shortDate(newest.addedAt!)}, category: ${newest.category}).`,
      `Highest-numbered BRC in this snapshot (numbering is not strictly chronological): ${highest.id} — ${highest.title} (category: ${highest.category}).`,
      '',
      'IMPORTANT RECENCY RULES:',
      '- BRC numbers are NOT assigned strictly in chronological order; always distinguish most recently added (by git addition date) from highest-numbered.',
      `- Anything merged into bsv-blockchain/BRCs after the snapshot date${catalogue.generated ? ` (${catalogue.generated})` : ''} is outside this pinned index; say so plainly.`,
      '- Do NOT claim any BRC mentioned elsewhere is absent from the formal index unless verified.',
      '',
      'TOP 10 MOST RECENTLY ADDED BRCs IN THE PINNED INDEX:',
      ...recent.map((b) => `- ${b.id}: ${b.title} [${b.category}] — added ${shortDate(b.addedAt!)}`),
    );
  } else {
    const topByNum = byNumber.slice(0, 10);
    citationPool.push(...topByNum.slice(0, 5));
    lines.push(
      `Highest-numbered BRC in this snapshot: ${highest.id} — ${highest.title} (category: ${highest.category}).`,
      '',
      'IMPORTANT DATE & ORDERING LIMITATION — DO NOT GUESS CHRONOLOGICAL RECENCY:',
      '- The pinned BRC index records specification numbers, titles, categories and paths, NOT per-BRC addition or merge dates.',
      '- BRC numbers are NOT strictly chronological (authors use reserved ranges and gaps, so a higher-numbered BRC can be older than a lower-numbered one).',
      `- Therefore, you MUST state plainly that this pinned snapshot${catalogue.generated ? ` (${catalogue.generated})` : ''} cannot confirm which single BRC was merged most recently chronologically, and point the reader to the live commit history at https://github.com/bsv-blockchain/BRCs/commits/master for exact merge order.`,
      '- You may list the highest-numbered BRCs in the snapshot as reference, explicitly labelling them as highest-numbered (not necessarily most recently added).',
      '- Do NOT claim any BRC mentioned elsewhere is absent from the formal index or only a draft unless the evidence explicitly establishes that.',
      '',
      'TOP 10 HIGHEST-NUMBERED BRCs IN THE PINNED INDEX (NOT CHRONOLOGICAL ORDER):',
      ...topByNum.map((b) => `- ${b.id}: ${b.title} [${b.category}]`),
    );
  }

  lines.push('', ...(categoryBlocks.length > 0 ? [...categoryBlocks, ''] : []), `CATEGORIES (${Object.keys(catalogue.byCategory).length}): ${categoryList}`);

  const seenUrls = new Set<string>();
  const citations: Grounding['citations'] = [];
  for (const b of citationPool) {
    if (!b.html_url || seenUrls.has(b.html_url)) continue;
    seenUrls.add(b.html_url);
    citations.push({
      label: `${b.id} — ${b.title}`,
      title: `${b.id}: ${b.title}`,
      url: b.html_url,
      date: b.addedAt ? shortDate(b.addedAt) : undefined,
      excerpt: `${b.id} (${b.category}) — ${b.title}${b.addedAt ? `, added ${shortDate(b.addedAt)}` : ''}, in the pinned BRC index${catalogue.generated ? ` (${catalogue.generated})` : ''}.`,
      sourceClass: 'spec',
    });
    if (citations.length >= 5) break;
  }
  citations.push({
    label: 'BSV Blockchain BRC Commit History',
    title: 'bsv-blockchain/BRCs — recent commits',
    url: 'https://github.com/bsv-blockchain/BRCs/commits/master',
    excerpt: `Live chronological history of BRC additions and updates (${catalogue.count} BRCs in the pinned index${catalogue.generated ? ` as of ${catalogue.generated}` : ''}).`,
    sourceClass: 'spec',
  });

  return {
    mode: 'mcp',
    evidenceText: lines.join('\n'),
    citations,
  };
}
