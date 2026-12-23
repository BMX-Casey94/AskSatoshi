/**
 * Runtime authenticity guardrail for the quote finder. The pinned archive is cleaned at
 * fetch time, but a stale or un-refreshed JSON file would still be served to users, so
 * the same rules are re-applied here: every record that reaches the index has been
 * checked to be Satoshi's own prose, with other people's quoted words cut out.
 *
 * Three failure modes are defended against:
 * - known bad ids, where the archive itself concatenated a whole thread into one entry;
 * - reposts and forwarded mail, where an author header hides a second voice in the body;
 * - mis-parsed private e-mails, where a correspondent's sentence opens the message.
 *
 * Cleaning runs in a fixed order — quoted-HTML strip, HTML to text, forward truncation,
 * line filtering, TTS normalise — because each step depends on what the previous one
 * has already removed.
 */

import { htmlToText, stripQuotedReplies } from '../htmlText.js';
import { sanitizeTtsText } from '../tts/sanitize.js';

export type QuoteKind = 'quote' | 'whitepaper' | 'post' | 'email';
export type QuoteKindFilter = 'all' | QuoteKind;

export interface RawArchiveDoc {
  id: string;
  kind: QuoteKind;
  title: string;
  date: string;
  url: string;
  text: string;
}

export interface VerifiedQuoteRecord {
  id: string;
  kind: QuoteKind;
  sourceLabel: string;
  title: string;
  date: string;
  url: string;
  text: string;
  chars: number;
}

/**
 * Ids whose archived body is not a single message by Satoshi. `post-bitcointalk-6/7/10/12`
 * are thread dumps the archive merged, and `email-private-malmi-3` is a 30 KB
 * concatenation of an entire FAQ exchange with Malmi.
 */
const DENYLISTED_IDS = new Set([
  'post-bitcointalk-6',
  'post-bitcointalk-7',
  'post-bitcointalk-10',
  'post-bitcointalk-12',
  'email-private-malmi-3',
]);

/** A repost is only suspect when its body carries a second author's header. */
const REPOST_TITLE = /^repost:/i;
const REPOST_AUTHOR_HEADER = /^-{4,}/m;
const REPOST_POSTED_HEADER = /Posted:\s*(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)/;

/**
 * Openings of Mike Hearn's own sentences that the archive's thread parser occasionally
 * attached to Satoshi's reply. Matched case-insensitively against the start of the
 * cleaned text, so genuine Satoshi prose later in the message is unaffected.
 */
const HEARN_MISPARSE_OPENINGS = [
  'are you planning on rejoining the community',
  'i reached the same conclusions about client only nodes',
  'release bitcoinj under the google name',
  'my best guess - it is the length of the global chain',
];

const HEARN_ID_PREFIX = 'email-private-hearn-';

/** Everything from the forward marker onwards belongs to the original sender. */
const FORWARD_DELIMITER =
  /(?:^|\n)\s*(?:-{4,}\s*(?:Original|Forwarded)\s+Message\s*-{4,}|Begin forwarded message:)/i;

const QUOTED_TEXT_HIDDEN = /^\[Quoted text hidden\]$/i;

/**
 * A line ending in "wrote:" introduces someone else's words: `Hal Finney wrote:`,
 * `James A. Donald wrote:`, `mmalmi@cc.hut.fi wrote:`, `Ray Dillinger (Bear) wrote:`,
 * and the date-stamped `On Sat, Oct 24, 2009 at 12:55:06AM +0100, Satoshi Nakamoto wrote:`
 * form all match. Matching the ending rather than each author's name keeps the rule
 * honest as new correspondents appear.
 *
 * `I wrote:` / `We wrote:` are deliberately kept: that is Satoshi introducing his own
 * quoted passage, which is still his voice. The length bound stops a long prose line
 * that happens to end in "wrote:" from being mistaken for a header.
 */
const ATTRIBUTION_WROTE = /wrote:\s*$/i;
const FIRST_PERSON_WROTE = /^(?:I|We)\s+wrote:\s*$/i;
const MAX_ATTRIBUTION_CHARS = 200;
const FROM_HEADER = /^From:\s+\S/;

const ALLOWED_HOSTS = new Set([
  'satoshi.nakamotoinstitute.org',
  'mmalmi.github.io',
  'plan99.net',
  'github.com',
]);

const FALLBACK_URL = 'https://satoshi.nakamotoinstitute.org/';

/** Below this, a "document" is a fragment or an artefact, not something worth quoting. */
const MIN_TEXT_CHARS = 25;

const KNOWN_KINDS: ReadonlySet<string> = new Set<QuoteKind>(['quote', 'whitepaper', 'post', 'email']);

/**
 * The source label shown beside a quote. The id prefix is the only reliable signal:
 * `kind` alone cannot tell BitcoinTalk from the P2P Foundation, or one mailing list
 * from another.
 */
export function sourceLabelFor(id: string, kind: QuoteKind): string {
  if (kind === 'quote') return 'Curated quote';
  if (kind === 'whitepaper') return 'Bitcoin Whitepaper';
  if (id.startsWith('post-bitcointalk-')) return 'BitcoinTalk';
  if (id.startsWith('post-p2pfoundation-')) return 'P2P Foundation';
  if (id.startsWith('email-cryptography-')) return 'Cryptography list';
  if (id.startsWith('email-bitcoin-list-')) return 'Bitcoin mailing list';
  if (id.startsWith('email-p2p-research-')) return 'P2P Research list';
  if (id.startsWith('email-private-malmi-')) return 'Email to Martti Malmi';
  if (id.startsWith('email-private-hearn-')) return 'Email to Mike Hearn';
  if (id.startsWith('email-private-finney-')) return 'Email to Hal Finney';
  if (id.startsWith('email-private-weidai-')) return 'Email to Wei Dai';
  return kind === 'post' ? 'Forum post' : 'Email';
}

/**
 * Only the archive hosts are cited. Anything else — a `javascript:` payload, a plain
 * `http:` link, or a lookalike domain — is replaced rather than dropped, so a record
 * with a corrupted url stays quotable but cannot send a reader somewhere unexpected.
 */
function safeUrl(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    if (url.protocol === 'https:' && ALLOWED_HOSTS.has(url.hostname)) return rawUrl;
  } catch {
    // Invalid url: fall through to the archive root.
  }
  return FALLBACK_URL;
}

function isAttributionLine(line: string): boolean {
  if (FIRST_PERSON_WROTE.test(line)) return false;
  if (line.length <= MAX_ATTRIBUTION_CHARS && ATTRIBUTION_WROTE.test(line)) return true;
  return FROM_HEADER.test(line);
}

/** Drop other people's words after the text has already been converted to plain text. */
function cleanLines(text: string): string {
  const truncated = text.split(FORWARD_DELIMITER)[0] ?? '';
  const kept = truncated.split('\n').filter((line) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('>')) return false;
    if (QUOTED_TEXT_HIDDEN.test(trimmed)) return false;
    return !isAttributionLine(trimmed);
  });
  return kept.join('\n');
}

function isRepostWithForeignHeader(title: string, text: string): boolean {
  if (!REPOST_TITLE.test(title)) return false;
  return REPOST_AUTHOR_HEADER.test(text) || REPOST_POSTED_HEADER.test(text);
}

function opensWithHearnSentence(id: string, text: string): boolean {
  if (!id.startsWith(HEARN_ID_PREFIX)) return false;
  const flat = text.toLowerCase().replace(/\s+/g, ' ').trimStart();
  return HEARN_MISPARSE_OPENINGS.some((opening) => flat.startsWith(opening));
}

/**
 * Re-derive every record from the raw archive document. Ordering is preserved so the
 * curated quotes stay in the archive's own sequence.
 */
export function filterAuthenticRecords(rawDocs: RawArchiveDoc[]): VerifiedQuoteRecord[] {
  const verified: VerifiedQuoteRecord[] = [];

  for (const raw of rawDocs) {
    if (DENYLISTED_IDS.has(raw.id)) continue;
    // An unrecognised kind would be indexed but never browsable, so it is dropped at the
    // door rather than silently appearing in search results and in no category.
    if (!KNOWN_KINDS.has(raw.kind)) continue;

    const title = sanitizeTtsText(htmlToText(raw.title));
    const text = sanitizeTtsText(cleanLines(htmlToText(stripQuotedReplies(raw.text))));

    if (isRepostWithForeignHeader(raw.title, text)) continue;
    if (opensWithHearnSentence(raw.id, text)) continue;
    if (text.length < MIN_TEXT_CHARS) continue;

    verified.push({
      id: raw.id,
      kind: raw.kind,
      sourceLabel: sourceLabelFor(raw.id, raw.kind),
      title,
      date: raw.date,
      url: safeUrl(raw.url),
      text,
      // Billing parity: the TTS quote is priced on the sanitised text, so `chars` must
      // be the length of exactly the string that will be spoken.
      chars: text.length,
    });
  }

  return verified;
}
