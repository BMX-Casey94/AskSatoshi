import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  filterAuthenticRecords,
  sourceLabelFor,
  type QuoteKind,
  type RawArchiveDoc,
} from './authenticity.js';

const DATA = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'data');

function doc(overrides: Partial<RawArchiveDoc> = {}): RawArchiveDoc {
  return {
    id: 'post-bitcointalk-1',
    kind: 'post',
    title: 'Thread title',
    date: '2010-01-01T00:00:00Z',
    url: 'https://satoshi.nakamotoinstitute.org/posts/bitcointalk/1/',
    text: 'The proof-of-work chain is a solution to the Byzantine generals problem.',
    ...overrides,
  };
}

function ids(docs: RawArchiveDoc[]): string[] {
  return filterAuthenticRecords(docs).map((r) => r.id);
}

describe('filterAuthenticRecords — denylist', () => {
  it('drops every denylisted archive id', () => {
    const denylisted = [
      'post-bitcointalk-6',
      'post-bitcointalk-7',
      'post-bitcointalk-10',
      'post-bitcointalk-12',
      'email-private-malmi-3',
    ];
    const raw = denylisted.map((id) => doc({ id, kind: id.startsWith('email') ? 'email' : 'post' }));
    expect(ids(raw)).toEqual([]);
  });

  it('keeps records that are not denylisted', () => {
    expect(ids([doc({ id: 'post-bitcointalk-8' })])).toEqual(['post-bitcointalk-8']);
  });
});

describe('filterAuthenticRecords — repost guard', () => {
  it('drops a Repost: title carrying a dashed author header', () => {
    const raw = doc({
      id: 'post-bitcointalk-99',
      title: 'Repost: Scaling debate',
      text: 'Some prose that looks like Satoshi wrote it here.\n--------\nPosted by: someone else',
    });
    expect(ids([raw])).toEqual([]);
  });

  it('drops a Repost: title carrying a Posted: weekday header', () => {
    const raw = doc({
      id: 'post-bitcointalk-98',
      title: 'repost: another thread',
      text: 'Prose that is long enough to survive the length floor.\nPosted: Mon Jan 01, 2010',
    });
    expect(ids([raw])).toEqual([]);
  });

  it('keeps a Repost: title whose body carries no repost header', () => {
    const raw = doc({
      id: 'post-bitcointalk-97',
      title: 'Repost: genuine thread',
      text: 'The proof-of-work chain is the solution, and this prose is long enough to keep.',
    });
    expect(ids([raw])).toEqual(['post-bitcointalk-97']);
  });

  it('keeps a non-Repost title even when the body has a dashed separator', () => {
    const raw = doc({
      id: 'post-bitcointalk-96',
      text: 'The proof-of-work chain is the solution.\n----------\nUnsubscribe from this list.',
    });
    expect(ids([raw])).toEqual(['post-bitcointalk-96']);
  });
});

describe('filterAuthenticRecords — Hearn mis-parse guard', () => {
  const sentences = [
    'Are you planning on rejoining the community at some point?',
    'I reached the same conclusions about client only nodes.',
    'Release BitCoinJ under the Google name if you want to.',
    'My best guess - it is the length of the global chain.',
  ];

  it.each(sentences)('drops a Hearn email that opens with %s', (sentence) => {
    const raw = doc({
      id: 'email-private-hearn-9-9',
      kind: 'email',
      url: 'https://plan99.net/~mike/satoshi-emails/thread1.html',
      text: `${sentence}\n\nThis tail is long enough to survive the length floor on its own.`,
    });
    expect(ids([raw])).toEqual([]);
  });

  it('ignores the Hearn opening when it appears mid-message rather than at the start', () => {
    const raw = doc({
      id: 'email-private-hearn-9-8',
      kind: 'email',
      url: 'https://plan99.net/~mike/satoshi-emails/thread1.html',
      text: "I've moved on to other things.\n\nAre you planning on rejoining the community at some point?",
    });
    expect(ids([raw])).toEqual(['email-private-hearn-9-8']);
  });

  it('keeps a Hearn email whose opening is Satoshi’s own prose', () => {
    const raw = doc({
      id: 'email-private-hearn-5-4',
      kind: 'email',
      url: 'https://plan99.net/~mike/satoshi-emails/thread5.html',
      text: "I've moved on to other things.  It's in good hands with Gavin and everyone.",
    });
    expect(ids([raw])).toEqual(['email-private-hearn-5-4']);
  });

  it('does not apply the Hearn guard to other correspondents', () => {
    const raw = doc({
      id: 'email-private-finney-1-1',
      kind: 'email',
      url: 'https://satoshi.nakamotoinstitute.org/emails/finney/1/',
      text: 'Are you planning on rejoining the community at some point? I ask because it matters.',
    });
    expect(ids([raw])).toEqual(['email-private-finney-1-1']);
  });
});

describe('filterAuthenticRecords — text cleaning', () => {
  it('strips HTML tags and decodes entities', () => {
    const raw = doc({
      text: '<div class="post">Bitcoin &amp; the <i>proof-of-work</i> chain.<br/>Second line.</div>',
    });
    const [record] = filterAuthenticRecords([raw]);
    expect(record?.text).toBe('Bitcoin & the proof-of-work chain.\nSecond line.');
  });

  it('removes quoted reply blocks before converting to text', () => {
    const raw = doc({
      text:
        '<div class="post">My own answer to this question is here.<div class="quoteheader">Quote from: someone</div>' +
        '<div class="quote">Words that belong to another user entirely.</div></div>',
    });
    const [record] = filterAuthenticRecords([raw]);
    expect(record?.text).toBe('My own answer to this question is here.');
  });

  it('drops residual > quoted lines', () => {
    const raw = doc({
      text: 'My own prose survives this cleaning pass.\n> someone else wrote this line\nAnother line of my own prose.',
    });
    const [record] = filterAuthenticRecords([raw]);
    expect(record?.text).toBe('My own prose survives this cleaning pass.\nAnother line of my own prose.');
  });

  it('drops [Quoted text hidden] markers', () => {
    const raw = doc({
      text: 'My own prose survives this cleaning pass.\n[Quoted text hidden]\nAnd a second line.',
    });
    const [record] = filterAuthenticRecords([raw]);
    expect(record?.text).toBe('My own prose survives this cleaning pass.\nAnd a second line.');
  });

  it('truncates a forwarded tail at the delimiter', () => {
    const raw = doc({
      text:
        'My own prose survives this cleaning pass.\n-------- Original Message --------\n' +
        'From: someone else\nSubject: something else entirely',
    });
    const [record] = filterAuthenticRecords([raw]);
    expect(record?.text).toBe('My own prose survives this cleaning pass.');
  });

  it('truncates a Begin forwarded message tail', () => {
    const raw = doc({
      text: 'My own prose survives this cleaning pass.\nBegin forwarded message:\nFrom: someone else',
    });
    const [record] = filterAuthenticRecords([raw]);
    expect(record?.text).toBe('My own prose survives this cleaning pass.');
  });

  it.each([
    'Hal Finney wrote:',
    'James A. Donald wrote:',
    'mmalmi@cc.hut.fi wrote:',
    'Ray Dillinger (Bear) wrote:',
    'Martien van Steenbergen wrote:',
    'On Sat, Oct 24, 2009 at 12:55:06AM +0100, Satoshi Nakamoto wrote:',
    'From: Nicholas Bohm 2009-01-25 10:17',
  ])('drops the bare attribution line %s', (line) => {
    const raw = doc({ text: `${line}\n\nMy own prose survives this cleaning pass.` });
    const [record] = filterAuthenticRecords([raw]);
    expect(record?.text).toBe('My own prose survives this cleaning pass.');
  });

  it('keeps a prose line that merely ends in wrote: but runs long', () => {
    const longLine = `The sentence I was answering when I said what I wrote: ${'and more of the same '.repeat(12)}wrote:`;
    const raw = doc({ text: `${longLine}\n\nMy own prose survives this cleaning pass.` });
    const [record] = filterAuthenticRecords([raw]);
    expect(record?.text).toContain('and more of the same');
  });

  it('keeps a first-person "I wrote:" line', () => {
    const raw = doc({
      text: 'I wrote:\nThe proof-of-work chain is the solution to the problem.',
    });
    const [record] = filterAuthenticRecords([raw]);
    expect(record?.text).toBe('I wrote:\nThe proof-of-work chain is the solution to the problem.');
  });

  it('normalises whitespace and invisible characters', () => {
    const raw = doc({ text: 'The proof-of-work\u200B chain   is\tthe solution.\r\nSecond line.' });
    const [record] = filterAuthenticRecords([raw]);
    expect(record?.text).toBe('The proof-of-work chain   is\tthe solution.\nSecond line.');
  });

  it('drops records whose cleaned text is shorter than 25 characters', () => {
    expect(ids([doc({ text: 'a'.repeat(24) })])).toEqual([]);
    expect(ids([doc({ text: '<div class="quote">all of it is someone else</div>' })])).toEqual([]);
  });

  it('keeps a record whose cleaned text is exactly 25 characters', () => {
    expect(ids([doc({ text: 'a'.repeat(25) })])).toEqual(['post-bitcointalk-1']);
  });

  it('cleans the title too', () => {
    const raw = doc({ title: 'Bitcoin &amp; <i>you</i>' });
    const [record] = filterAuthenticRecords([raw]);
    expect(record?.title).toBe('Bitcoin & you');
  });
});

describe('filterAuthenticRecords — url allow-list', () => {
  it.each([
    'https://satoshi.nakamotoinstitute.org/posts/bitcointalk/1/',
    'https://mmalmi.github.io/satoshi/#email-42',
    'https://plan99.net/~mike/satoshi-emails/thread1.html',
    'https://github.com/NakamotoInstitute/nakamotoinstitute.org',
  ])('keeps the allow-listed url %s', (url) => {
    const [record] = filterAuthenticRecords([doc({ url })]);
    expect(record?.url).toBe(url);
  });

  it.each([
    'javascript:alert(1)',
    'http://satoshi.nakamotoinstitute.org/posts/bitcointalk/1/',
    'https://evil.example.com/posts/bitcointalk/1/',
    'https://satoshi.nakamotoinstitute.org.evil.example.com/x',
    'not a url at all',
    '',
  ])('falls back for the disallowed url %s', (url) => {
    const [record] = filterAuthenticRecords([doc({ url })]);
    expect(record?.url).toBe('https://satoshi.nakamotoinstitute.org/');
  });
});

describe('filterAuthenticRecords — record shape', () => {
  it('sets chars to the exact cleaned text length and resolves the source label', () => {
    const raw = doc({ id: 'email-cryptography-1', kind: 'email' });
    const [record] = filterAuthenticRecords([raw]);
    expect(record).toMatchObject({
      id: 'email-cryptography-1',
      kind: 'email',
      sourceLabel: 'Cryptography list',
      date: '2010-01-01T00:00:00Z',
    });
    expect(record?.chars).toBe(record?.text.length);
  });

  it('preserves input order', () => {
    const raw = [
      doc({ id: 'post-bitcointalk-3' }),
      doc({ id: 'post-bitcointalk-1' }),
      doc({ id: 'post-bitcointalk-2' }),
    ];
    expect(ids(raw)).toEqual(['post-bitcointalk-3', 'post-bitcointalk-1', 'post-bitcointalk-2']);
  });

  it('returns an empty array for empty input', () => {
    expect(filterAuthenticRecords([])).toEqual([]);
  });

  it('drops a record whose kind is not one of the four known kinds', () => {
    const raw = doc({ id: 'post-bitcointalk-95' });
    const unknownKind = { ...raw, kind: 'forum' as QuoteKind };
    expect(filterAuthenticRecords([unknownKind])).toEqual([]);
  });
});

describe('sourceLabelFor', () => {
  const cases: Array<[string, QuoteKind, string]> = [
    ['quote-0', 'quote', 'Curated quote'],
    ['whitepaper-abstract', 'whitepaper', 'Bitcoin Whitepaper'],
    ['whitepaper-7', 'whitepaper', 'Bitcoin Whitepaper'],
    ['post-bitcointalk-1', 'post', 'BitcoinTalk'],
    ['post-p2pfoundation-1', 'post', 'P2P Foundation'],
    ['email-cryptography-1', 'email', 'Cryptography list'],
    ['email-bitcoin-list-1', 'email', 'Bitcoin mailing list'],
    ['email-p2p-research-1', 'email', 'P2P Research list'],
    ['email-private-malmi-1', 'email', 'Email to Martti Malmi'],
    ['email-private-hearn-1-1', 'email', 'Email to Mike Hearn'],
    ['email-private-finney-1-1', 'email', 'Email to Hal Finney'],
    ['email-private-weidai-1-1', 'email', 'Email to Wei Dai'],
    ['post-unknown-1', 'post', 'Forum post'],
    ['email-unknown-1', 'email', 'Email'],
  ];

  it.each(cases)('labels %s as %s', (id, kind, label) => {
    expect(sourceLabelFor(id, kind)).toBe(label);
  });
});

describe('real-data integrity', () => {
  interface ArchiveFile {
    documents: RawArchiveDoc[];
  }

  function load(name: string): RawArchiveDoc[] {
    return (JSON.parse(readFileSync(join(DATA, name), 'utf8')) as ArchiveFile).documents;
  }

  const raw = [...load('satoshi-corpus.json'), ...load('satoshi-whitepaper.json')];
  const verified = filterAuthenticRecords(raw);

  it('keeps at least 850 verified records', () => {
    expect(verified.length).toBeGreaterThanOrEqual(850);
  });

  it('keeps exactly 13 whitepaper records and at least 160 curated quotes', () => {
    expect(verified.filter((r) => r.kind === 'whitepaper')).toHaveLength(13);
    expect(verified.filter((r) => r.kind === 'quote').length).toBeGreaterThanOrEqual(160);
  });

  it('contains no denylisted ids', () => {
    const denylisted = new Set([
      'post-bitcointalk-6',
      'post-bitcointalk-7',
      'post-bitcointalk-10',
      'post-bitcointalk-12',
      'email-private-malmi-3',
    ]);
    expect(verified.filter((r) => denylisted.has(r.id))).toEqual([]);
  });

  it('contains no residual quoted text or forward headers', () => {
    const offenders = verified.filter((r) => {
      if (r.text.includes('-------- Original Message --------')) return true;
      if (/\[Quoted text hidden\]/i.test(r.text)) return true;
      return r.text.split('\n').some((line) => line.trim().startsWith('>'));
    });
    expect(offenders.map((r) => r.id)).toEqual([]);
  });

  it('contains none of the known Mike Hearn quoted sentences', () => {
    const sentences = [
      'are you planning on rejoining the community',
      'i reached the same conclusions about client only nodes',
      'release bitcoinj under the google name',
      'my best guess - it is the length of the global chain',
    ];
    const offenders = verified.filter((r) => {
      const flat = r.text.toLowerCase().replace(/\s+/g, ' ');
      return sentences.some((s) => flat.includes(s));
    });
    expect(offenders.map((r) => r.id)).toEqual([]);
  });

  it('keeps email-private-hearn-5-4 with Satoshi’s opening line', () => {
    const record = verified.find((r) => r.id === 'email-private-hearn-5-4');
    expect(record).toBeDefined();
    expect(record?.text.startsWith("I've moved on to other things.")).toBe(true);
  });

  it('gives every record an https url and chars equal to its text length', () => {
    const offenders = verified.filter((r) => !r.url.startsWith('https://') || r.chars !== r.text.length);
    expect(offenders.map((r) => r.id)).toEqual([]);
  });

  it('gives every record a non-empty title, date and source label', () => {
    const offenders = verified.filter(
      (r) => r.title.length === 0 || r.date.length === 0 || r.sourceLabel.length === 0,
    );
    expect(offenders.map((r) => r.id)).toEqual([]);
  });

  it('has no duplicate ids', () => {
    const seen = new Set<string>();
    const duplicates: string[] = [];
    for (const r of verified) {
      if (seen.has(r.id)) duplicates.push(r.id);
      seen.add(r.id);
    }
    expect(duplicates).toEqual([]);
  });
});
