import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { VerifiedQuoteRecord } from './authenticity.js';
import { SatoshiQuoteIndex, buildExcerpt, loadQuoteIndex } from './index.js';

const tempDirs: string[] = [];

afterAll(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function record(overrides: Partial<VerifiedQuoteRecord> & { id: string }): VerifiedQuoteRecord {
  const text = overrides.text ?? 'The proof-of-work chain is a solution to the Byzantine generals problem.';
  return {
    kind: 'post',
    sourceLabel: 'Forum post',
    title: 'Thread title',
    date: '2010-01-01T00:00:00Z',
    url: 'https://satoshi.nakamotoinstitute.org/posts/bitcointalk/1/',
    text,
    chars: text.length,
    ...overrides,
  };
}

const QUOTES = [
  record({
    id: 'quote-0',
    kind: 'quote',
    sourceLabel: 'Curated quote',
    title: 'Quoted remark',
    date: '2010-12-11',
    text: "It would have been nice to get this attention in any other context. WikiLeaks has kicked the hornet's nest.",
  }),
  record({
    id: 'quote-1',
    kind: 'quote',
    sourceLabel: 'Curated quote',
    title: 'Quoted remark',
    date: '2010-12-05',
    text: 'The project needs to grow gradually so the software can be strengthened along the way.',
  }),
];

const WHITEPAPER = [
  record({
    id: 'whitepaper-3',
    kind: 'whitepaper',
    sourceLabel: 'Bitcoin Whitepaper',
    title: 'Bitcoin Whitepaper — 3. Timestamp Server',
    date: '2008-10-31T18:10:00Z',
    text: 'The solution we propose begins with a timestamp server. A timestamp server works by taking a hash.',
  }),
  record({
    id: 'whitepaper-abstract',
    kind: 'whitepaper',
    sourceLabel: 'Bitcoin Whitepaper',
    title: 'Bitcoin Whitepaper — Abstract',
    date: '2008-10-31T18:10:00Z',
    text: 'A purely peer-to-peer version of electronic cash would allow online payments to be sent directly.',
  }),
  record({
    id: 'whitepaper-1',
    kind: 'whitepaper',
    sourceLabel: 'Bitcoin Whitepaper',
    title: 'Bitcoin Whitepaper — 1. Introduction',
    date: '2008-10-31T18:10:00Z',
    text: 'Commerce on the Internet has come to rely almost exclusively on financial institutions serving as trusted third parties.',
  }),
];

const POSTS = [
  record({
    id: 'post-bitcointalk-2',
    date: '2010-07-29T02:00:38Z',
    text: "If you don't believe me or don't get it, I don't have time to try to convince you, sorry.",
  }),
  record({
    id: 'post-bitcointalk-1',
    date: '2011-03-07T21:12:00Z',
    text: 'The current system where every user is a network node is not the intended configuration for large scale.',
  }),
];

const EMAILS = [
  record({
    id: 'email-private-hearn-5-4',
    kind: 'email',
    sourceLabel: 'Email to Mike Hearn',
    date: '2011-04-26T00:00:00Z',
    text: "I've moved on to other things. It's in good hands with Gavin and everyone.",
  }),
];

function ids(records: VerifiedQuoteRecord[]): string[] {
  return records.map((r) => r.id);
}

function indexOf(records: VerifiedQuoteRecord[]): SatoshiQuoteIndex {
  return new SatoshiQuoteIndex(records);
}

const ALL = [...QUOTES, ...WHITEPAPER, ...POSTS, ...EMAILS];

describe('SatoshiQuoteIndex — size', () => {
  it('reports the number of verified records it holds', () => {
    expect(indexOf(ALL).size).toBe(ALL.length);
    expect(indexOf([]).size).toBe(0);
  });
});

describe('SatoshiQuoteIndex — empty query ordering', () => {
  it('puts curated quotes first, then the whitepaper in canonical order, then posts and emails newest-first', () => {
    const result = indexOf(ALL).search({ q: '' });
    expect(ids(result.items)).toEqual([
      'quote-0',
      'quote-1',
      'whitepaper-abstract',
      'whitepaper-1',
      'whitepaper-3',
      'email-private-hearn-5-4',
      'post-bitcointalk-1',
      'post-bitcointalk-2',
    ]);
  });

  it('treats a whitespace-only query as empty', () => {
    expect(ids(indexOf(ALL).search({ q: '   ' }).items)).toEqual(ids(indexOf(ALL).search({ q: '' }).items));
  });

  it('returns whitepaper sections in canonical order for kind whitepaper', () => {
    expect(ids(indexOf(ALL).search({ q: '', kind: 'whitepaper' }).items)).toEqual([
      'whitepaper-abstract',
      'whitepaper-1',
      'whitepaper-3',
    ]);
  });

  it('returns curated quotes in archive order for kind quote', () => {
    expect(ids(indexOf(ALL).search({ q: '', kind: 'quote' }).items)).toEqual(['quote-0', 'quote-1']);
  });

  it('returns posts and emails newest-first for kind post and email', () => {
    expect(ids(indexOf(ALL).search({ q: '', kind: 'post' }).items)).toEqual([
      'post-bitcointalk-1',
      'post-bitcointalk-2',
    ]);
    expect(ids(indexOf(ALL).search({ q: '', kind: 'email' }).items)).toEqual(['email-private-hearn-5-4']);
  });

  it('breaks date ties deterministically by id', () => {
    const tied = [
      record({ id: 'post-bitcointalk-20', date: '2010-05-05T00:00:00Z' }),
      record({ id: 'post-bitcointalk-21', date: '2010-05-05T00:00:00Z' }),
    ];
    expect(ids(indexOf(tied).search({ q: '', kind: 'post' }).items)).toEqual([
      'post-bitcointalk-20',
      'post-bitcointalk-21',
    ]);
  });

  it('omits categories with no records', () => {
    const result = indexOf(QUOTES).search({ q: '' });
    expect(ids(result.items)).toEqual(['quote-0', 'quote-1']);
    expect(result.total).toBe(2);
  });

  it('returns an empty result for an empty index', () => {
    expect(indexOf([]).search({ q: '' })).toEqual({ total: 0, hasMore: false, items: [] });
  });
});

describe('SatoshiQuoteIndex — non-empty query', () => {
  it('ranks an exact phrase match first', () => {
    const result = indexOf(ALL).search({ q: "If you don't believe me" });
    expect(result.items[0]?.id).toBe('post-bitcointalk-2');
  });

  it('matches an exact short phrase even when every word is common', () => {
    const common = [
      record({ id: 'post-bitcointalk-30', text: 'It is what it is, and the time is the time.' }),
      record({ id: 'post-bitcointalk-31', text: 'What is it? It is the time of the thing.' }),
    ];
    const result = indexOf(common).search({ q: 'It is what it is' });
    expect(result.items[0]?.id).toBe('post-bitcointalk-30');
    // The second document shares the words but not the phrase, so it still ranks second
    // rather than being excluded — BM25 alone cannot tell them apart.
    expect(ids(result.items)).toEqual(['post-bitcointalk-30', 'post-bitcointalk-31']);
  });

  it('matches punctuation-heavy phrases that tokenise to nothing useful', () => {
    const records = [
      record({ id: 'post-bitcointalk-40', text: 'The ratio is 21,000,000 / 4 = 5,250,000 coins per halving.' }),
      record({ id: 'post-bitcointalk-41', text: 'Nothing relevant is written in this particular document at all.' }),
    ];
    const result = indexOf(records).search({ q: '21,000,000 / 4' });
    expect(ids(result.items)).toEqual(['post-bitcointalk-40']);
  });

  it('finds documents by title as well as body', () => {
    const records = [
      record({ id: 'post-bitcointalk-50', title: 'Re: Timestamp server', text: 'Nothing relevant here in the body.' }),
      record({ id: 'post-bitcointalk-51', title: 'Unrelated thread', text: 'Nothing relevant here either.' }),
    ];
    expect(ids(indexOf(records).search({ q: 'timestamp' }).items)).toEqual(['post-bitcointalk-50']);
  });

  it('filters strictly by kind', () => {
    const result = indexOf(ALL).search({ q: 'timestamp', kind: 'whitepaper' });
    expect(ids(result.items)).toEqual(['whitepaper-3']);
    expect(result.items.every((item) => item.kind === 'whitepaper')).toBe(true);
  });

  it('returns no items for a query with no match', () => {
    expect(indexOf(ALL).search({ q: 'zzzzqqq' })).toEqual({ total: 0, hasMore: false, items: [] });
  });

  it('prefers curated quotes on a tie when kind is all', () => {
    const tie = [
      record({ id: 'post-bitcointalk-60', text: 'Escrow protects both parties in a trade.' }),
      record({ id: 'quote-60', kind: 'quote', sourceLabel: 'Curated quote', text: 'Escrow protects both parties in a trade.' }),
    ];
    const result = indexOf(tie).search({ q: 'escrow protects both parties in a trade' });
    expect(result.items[0]?.id).toBe('quote-60');
  });

  it('orders results deterministically for equal scores', () => {
    const same = [
      record({ id: 'post-bitcointalk-71', text: 'Escrow protects both parties.' }),
      record({ id: 'post-bitcointalk-70', text: 'Escrow protects both parties.' }),
    ];
    const first = indexOf(same).search({ q: 'escrow protects both parties' });
    const second = indexOf(same).search({ q: 'escrow protects both parties' });
    expect(ids(first.items)).toEqual(ids(second.items));
    expect(ids(first.items)).toEqual(['post-bitcointalk-70', 'post-bitcointalk-71']);
  });

  it('tolerates a query that is only punctuation', () => {
    expect(indexOf(ALL).search({ q: '!!!' })).toEqual({ total: 0, hasMore: false, items: [] });
  });
});

describe('SatoshiQuoteIndex — pagination', () => {
  const many = Array.from({ length: 5 }, (_unused, i) =>
    record({ id: `quote-${i}`, kind: 'quote', sourceLabel: 'Curated quote', date: `2010-01-0${i + 1}` }),
  );

  it('defaults to a limit of 15 and an offset of 0', () => {
    const result = indexOf(many).search();
    expect(result.items).toHaveLength(5);
    expect(result.total).toBe(5);
    expect(result.hasMore).toBe(false);
  });

  it('slices by limit and offset and reports hasMore', () => {
    const result = indexOf(many).search({ limit: 2, offset: 1 });
    expect(ids(result.items)).toEqual(['quote-1', 'quote-2']);
    expect(result.total).toBe(5);
    expect(result.hasMore).toBe(true);
  });

  it('reports hasMore false on the final page', () => {
    const result = indexOf(many).search({ limit: 2, offset: 4 });
    expect(ids(result.items)).toEqual(['quote-4']);
    expect(result.hasMore).toBe(false);
  });

  it('returns an empty page past the end', () => {
    const result = indexOf(many).search({ limit: 2, offset: 99 });
    expect(result.items).toEqual([]);
    expect(result.total).toBe(5);
    expect(result.hasMore).toBe(false);
  });

  it('paginates a non-empty query consistently', () => {
    const first = indexOf(ALL).search({ q: 'the', limit: 2, offset: 0 });
    const second = indexOf(ALL).search({ q: 'the', limit: 2, offset: 2 });
    expect(first.total).toBe(second.total);
    expect(first.items.map((i) => i.id)).not.toEqual(second.items.map((i) => i.id));
  });

  it('clamps out-of-range limits and offsets instead of slicing from the end', () => {
    const many = Array.from({ length: 5 }, (_unused, i) => record({ id: `quote-${i}`, kind: 'quote' }));
    const index = indexOf(many);
    expect(index.search({ limit: 0 }).items).toHaveLength(1);
    expect(index.search({ limit: -3 }).items).toHaveLength(1);
    expect(index.search({ limit: 999 }).items).toHaveLength(5);
    expect(index.search({ offset: -1 }).items).toHaveLength(5);
    expect(index.search({ limit: Number.NaN }).items).toHaveLength(5);
  });
});

describe('SatoshiQuoteIndex — result shape', () => {
  it('returns the verified record fields plus a plain-text excerpt', () => {
    const [item] = indexOf(QUOTES).search({ q: '' }).items;
    expect(item).toMatchObject({
      id: 'quote-0',
      kind: 'quote',
      sourceLabel: 'Curated quote',
      title: 'Quoted remark',
      date: '2010-12-11',
      url: 'https://satoshi.nakamotoinstitute.org/posts/bitcointalk/1/',
    });
    expect(item?.chars).toBe(item?.text.length);
    expect(item?.excerpt).toBe(item?.text);
  });

  it('collapses newlines in the excerpt but not in the text', () => {
    const multi = record({
      id: 'post-bitcointalk-80',
      text: 'First paragraph of the post.\n\nSecond paragraph of the post.',
    });
    const [item] = indexOf([multi]).search({ q: '' }).items;
    expect(item?.excerpt).toBe('First paragraph of the post. Second paragraph of the post.');
    expect(item?.text).toBe('First paragraph of the post.\n\nSecond paragraph of the post.');
  });
});

describe('SatoshiQuoteIndex — excerpt builder', () => {
  const longText =
    `${'Filler sentence that pads the beginning of the document. '.repeat(6)}` +
    'The critical remark about escrow and arbitration sits here. ' +
    `${'More filler that pads the end of the document. '.repeat(6)}`;

  const long = record({ id: 'post-bitcointalk-90', text: longText.trim() });

  it('keeps a short document intact', () => {
    const short = record({ id: 'post-bitcointalk-91', text: 'A short remark about escrow.' });
    expect(indexOf([short]).search({ q: 'escrow' }).items[0]?.excerpt).toBe('A short remark about escrow.');
  });

  it('centres a long excerpt on the matched phrase and marks both truncations', () => {
    const [item] = indexOf([long]).search({ q: 'escrow and arbitration' }).items;
    const excerpt = item?.excerpt ?? '';
    expect(excerpt).toContain('escrow and arbitration');
    expect(excerpt.length).toBeLessThanOrEqual(220);
    expect(excerpt.startsWith('…')).toBe(true);
    expect(excerpt.endsWith('…')).toBe(true);
  });

  it('never exceeds the length cap, even when both ends are truncated', () => {
    const [item] = indexOf([long]).search({ q: 'escrow and arbitration' }).items;
    // 220 includes the two ellipses, so a strict cap holds for the client's fixed row.
    expect(item?.excerpt.length).toBeLessThanOrEqual(220);
    expect(item?.excerpt.length).toBeGreaterThanOrEqual(200);
  });

  it('respects a custom length cap', () => {
    const excerpt = buildExcerpt(longText.trim(), 'escrow and arbitration', 100);
    expect(excerpt.length).toBeLessThanOrEqual(100);
    expect(excerpt).toContain('escrow');
  });

  it('keeps the match visible when a long unbroken token sits near the window edge', () => {
    const withToken = `${'padding words here '.repeat(12)}${'z'.repeat(300)} the needle phrase follows the token ${'tail words '.repeat(12)}`;
    const excerpt = buildExcerpt(withToken, 'needle phrase', 220);
    expect(excerpt.length).toBeLessThanOrEqual(220);
    expect(excerpt).toContain('needle phrase');
  });

  it('hard-cuts a document with no spaces at all', () => {
    const noSpaces = 'x'.repeat(600);
    // No match in the body, so the excerpt starts at the document opening: only the
    // trailing ellipsis is expected.
    const excerpt = buildExcerpt(noSpaces, 'zzz', 220);
    expect(excerpt.length).toBeLessThanOrEqual(220);
    expect(excerpt.startsWith('…')).toBe(false);
    expect(excerpt.endsWith('…')).toBe(true);
  });

  it('starts at a word boundary rather than mid-word', () => {
    const [item] = indexOf([long]).search({ q: 'escrow and arbitration' }).items;
    expect(item?.excerpt.slice(1, 8)).toMatch(/^[A-Za-z]/);
  });

  it('falls back to the first usable query word when the phrase is absent from the body', () => {
    const [item] = indexOf([long]).search({ q: 'arbitration zzzznotpresent' }).items;
    expect(item?.excerpt).toContain('arbitration');
    expect(item?.excerpt.length).toBeLessThanOrEqual(220);
  });

  it('excerpts from the start when the query matches only the title', () => {
    const titled = record({
      id: 'post-bitcointalk-92',
      title: 'Escrow thoughts',
      text: longText.trim(),
    });
    // "thoughts" appears in the title only, so there is nothing in the body to centre on.
    const [item] = indexOf([titled]).search({ q: 'thoughts' }).items;
    expect(item?.excerpt.startsWith('…')).toBe(false);
    expect(item?.excerpt.endsWith('…')).toBe(true);
    expect(item?.excerpt.length).toBeLessThanOrEqual(220);
  });
});

describe('loadQuoteIndex', () => {
  it('loads the pinned corpus and whitepaper from disk', () => {
    const index = loadQuoteIndex();
    expect(index.size).toBeGreaterThanOrEqual(850);
  });

  it('finds peer-to-peer across the whitepaper and curated quotes', () => {
    const index = loadQuoteIndex();
    const result = index.search({ q: 'peer-to-peer', limit: 30 });
    expect(result.total).toBeGreaterThan(0);
    const kinds = new Set(result.items.map((item) => item.kind));
    expect(kinds.has('whitepaper')).toBe(true);
    expect(kinds.has('quote')).toBe(true);
  });

  it('ranks the exact "If you don’t believe me" remark first on the real data', () => {
    const index = loadQuoteIndex();
    const result = index.search({ q: "If you don't believe me", limit: 5 });
    expect(result.items[0]?.id).toBe('post-bitcointalk-287');
  });

  it('returns the whitepaper sections in canonical order from the real data', () => {
    const index = loadQuoteIndex();
    const result = index.search({ q: '', kind: 'whitepaper', limit: 13 });
    expect(result.items.map((item) => item.id)).toEqual([
      'whitepaper-abstract',
      'whitepaper-1',
      'whitepaper-2',
      'whitepaper-3',
      'whitepaper-4',
      'whitepaper-5',
      'whitepaper-6',
      'whitepaper-7',
      'whitepaper-8',
      'whitepaper-9',
      'whitepaper-10',
      'whitepaper-11',
      'whitepaper-12',
    ]);
  });

  it('never returns a denylisted record from the real data', () => {
    const index = loadQuoteIndex();
    const result = index.search({ q: 'bitcoin', limit: 30 });
    expect(result.items.map((item) => item.id)).not.toContain('email-private-malmi-3');
  });

  it('warns and returns an empty index when the data files are missing', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const index = loadQuoteIndex({
        corpusPath: join(tmpdir(), 'no-such-corpus-file.json'),
        whitepaperPath: join(tmpdir(), 'no-such-whitepaper-file.json'),
      });
      expect(index.size).toBe(0);
      expect(index.search({ q: '' })).toEqual({ total: 0, hasMore: false, items: [] });
      expect(warn).toHaveBeenCalledTimes(2);
      expect(log).toHaveBeenCalledWith('[quotes] loaded 0 verified Satoshi records');
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });

  it('keeps the corpus when only the whitepaper is missing', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const index = loadQuoteIndex({ whitepaperPath: join(tmpdir(), 'no-such-whitepaper-file.json') });
      expect(index.size).toBeGreaterThanOrEqual(850);
      expect(index.search({ q: '', kind: 'whitepaper' }).total).toBe(0);
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });

  it('warns and skips a corrupt data file rather than throwing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'quotes-corrupt-'));
    tempDirs.push(dir);
    const corrupt = join(dir, 'corrupt.json');
    await writeFile(corrupt, '{ not json', 'utf8');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const index = loadQuoteIndex({ corpusPath: corrupt, whitepaperPath: corrupt });
      expect(index.size).toBe(0);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });

  it('warns and skips a data file with no documents array', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'quotes-nodocs-'));
    tempDirs.push(dir);
    const empty = join(dir, 'empty.json');
    await writeFile(empty, JSON.stringify({ pin: {} }), 'utf8');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const index = loadQuoteIndex({ corpusPath: empty, whitepaperPath: empty });
      expect(index.size).toBe(0);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });
});
