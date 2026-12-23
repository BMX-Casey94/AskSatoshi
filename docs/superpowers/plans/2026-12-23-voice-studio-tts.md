# Standalone Voice Studio (TTS) & Verified Satoshi Quote Finder — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a standalone, mobile-optimised Voice Studio pop-up modal launched from a rounded `Voice` button in the top-right navigation bar on all pages, letting users paste their own text or search verified Satoshi Nakamoto writings (curated Nakamoto Institute quotes, cleaned emails/forum posts, and the 31 October 2008 Bitcoin whitepaper) and pay via BRC-100 BSV using the existing `/api/tts` pipeline.

**Architecture:** Clean the Satoshi corpus ingestion scripts and pin the Bitcoin whitepaper separately in `server/data/satoshi-whitepaper.json` so existing chat BM25 and activity timelines stay untouched. Expose verified quote search on a dedicated `/api/quotes` router with its own `90 req/min` rate limiter and runtime authenticity guardrail, harden `/api/tts/speak` against whitespace-only and SSML/control-character payloads before payment verification, and build a tabbed `VoiceStudioModal` mounted once at `client/src/main.tsx` with `localStorage` clip history and a top-right `VoiceNavButton` across all four headers.

**Tech Stack:** Node 22, TypeScript, Express 5, Zod 4, MiniSearch, express-rate-limit, React 19, Vite 8, Vitest 4, `@bsv/sdk` (BRC-100).

## Global Constraints

- **Shell:** Windows PowerShell 5.1 — chain commands with `; if ($LASTEXITCODE -eq 0) { ... }`, never `&&`.
- **Tests command:** `npm --prefix server exec vitest -- run <path>` runs both `server/src/**/*.test.ts` and `client/src/**/*.test.ts` (client tests run via server's Vitest config). Full test suite: `npm test`. Typecheck: `npm run typecheck`. Build: `npm run build`.
- **UK English copy:** All user-facing text uses UK English (`synthesise`, `synthesising`, `optimised`, `unauthorised`, etc.).
- **No external icon libraries:** All icons are hand-rolled inline 24×24 SVGs in `client/src/components/icons.tsx`.
- **Voice disclosure (exact, tested by `client/src/lib/ttsVoice.test.ts`):** Reuse `TTS_VOICE_LABEL` (`AI-generated voice`) and `TTS_VOICE_DISCLOSURE` (`This voice is an AI-generated recreation of Dr. Craig Steven Wright's voice. It is not a recording of him.`) from `client/src/lib/ttsVoice.ts`. Do not alter `ttsVoice.ts`.
- **Pricing parity:** Reuse `COST_USD_PER_1000_CHARS = 0.04`, `PRICE_MULTIPLIER = 2.5`, `RATE_BUFFER = 0.9`, `MIN_BILLED_CHARS = 100` (matching `server/src/tts/pricing.ts`).
- **Vercel static file tracing (`@vercel/nft`):** Any server file loading `server/data/*.json` MUST construct its default path via a literal `join(dirname(fileURLToPath(import.meta.url)), ...)` string inside that module.
- **Privacy & logging:** Never log user TTS text or `/api/quotes` search query strings.
- **Legal revision stamp:** Never edit hashes in `client/src/legalRevision.ts` by hand — edit `LegalPage.tsx` inside `{/* legal-copy:start */}...{/* legal-copy:end */}` and run `node client/scripts/stampLegalDate.mjs`.
- **No untracked scratch commits:** Never commit `.research-tmp/` or `.superpowers/`. Stage explicit file paths on every commit.

---

## File Structure Map

### Server
- Modify: `server/scripts/fetch-satoshi-corpus.mjs` — exclude BitcoinTalk `Repost:` other-user threads; decode HTML before `>` line stripping.
- Modify: `server/scripts/privateEmails.mjs` — depth-tracked Hearn `<div>` extraction + `<blockquote>` / `[Quoted text hidden]` / `<wbr>` / `"Mike Hearn wrote:"` stripping; Malmi forward-delimiter truncation before min-length check.
- Create: `server/scripts/fetch-satoshi-whitepaper.mjs` — fetches `server/content/library/bitcoin.en.md` from `NakamotoInstitute/nakamotoinstitute.org`, parses Abstract + Sections 1–12 into clean prose, writes `server/data/satoshi-whitepaper.json`.
- Modify: `server/data/satoshi-corpus.json` — refreshed via `npm --prefix server run fetch-corpus`.
- Create: `server/data/satoshi-whitepaper.json` — generated via `npm --prefix server run fetch-whitepaper`.
- Modify: `server/package.json`, `package.json` — add `fetch-whitepaper` script.
- Create: `server/src/tts/sanitize.ts` & `server/src/tts/sanitize.test.ts` — shared `SSML_TAG_RE`, `sanitizeTtsText()`, `validateSpeakText()`.
- Modify: `server/src/tts/routes.ts` & `server/src/tts/routes.test.ts` — enforce `validateSpeakText(text)` before payment verification in `POST /api/tts/speak`.
- Create: `server/src/quotes/authenticity.ts` & `server/src/quotes/authenticity.test.ts` — runtime authenticity guardrail, denylist, residual quote/forward stripper, URL host allow-list, `sourceLabel` resolver.
- Create: `server/src/quotes/index.ts` & `server/src/quotes/index.test.ts` — `SatoshiQuoteIndex` (MiniSearch BM25 + exact-substring boost + canonical whitepaper order + excerpt builder) and `loadQuoteIndex()`.
- Create: `server/src/quotes/routes.ts` & `server/src/quotes/routes.test.ts` — Express router mounted at `/api/quotes` with dedicated `90 req/min` limiter and Zod validation.
- Modify: `server/src/index.ts` — boot `loadQuoteIndex()` and mount `app.use('/api/quotes', createQuotesRouter(...))`.

### Client
- Create: `client/src/lib/ttsText.ts` & `client/src/lib/ttsText.test.ts` — `sanitizeTtsText()`, `estimateTtsSatoshis()`, `formatSats()`, `formatUsd()`, `formatEstimatedLength()`.
- Create: `client/src/lib/quotes.ts` — typed `fetchQuotes()` client for `GET /api/quotes`.
- Create: `client/src/lib/voiceHistory.ts` & `client/src/lib/voiceHistory.test.ts` — validated `localStorage` paid-clip store (cap 20, strict audio URL regex).
- Modify: `client/src/lib/tts.ts` — return `{ purchaseId, audioUrl, durationSeconds }` from `submitSpeak` / `payAndSpeak`.
- Modify: `client/src/components/ReadAloudButton.tsx` — pipe `renderPlainText(text)` through `sanitizeTtsText()`.
- Modify: `client/src/components/ReadAloudPayModal.tsx` — reuse shared formatters from `client/src/lib/ttsText.ts`.
- Modify: `client/src/components/icons.tsx` — add `VoiceWaveIcon` and `SearchIcon`.
- Create: `client/src/components/VoiceQuoteBrowser.tsx` — debounced quote search, source filter pills, result cards, pagination.
- Create: `client/src/components/VoiceHistoryList.tsx` — replay/download/remove list for saved paid clips.
- Create: `client/src/components/VoiceStudioModal.tsx` — tabbed modal (`Text`, `Satoshi Quotes`, `Recent`), provenance banner, live price estimate, inline confirm/pay/synth/player state machine, dismissal lock during payment/synthesis.
- Create: `client/src/voiceStudio.css` — rounded nav pill + desktop dialog + mobile bottom sheet styles.
- Create: `client/src/components/VoiceNavButton.tsx` — rounded `Voice` pill button subscribed to `getTtsStatus()`.
- Modify: `client/src/main.tsx`, `client/src/App.tsx`, `client/src/components/ChatView.tsx`, `client/src/components/SatoshiActivityPage.tsx`, `client/src/components/LegalPage.tsx`, `client/src/legalRevision.ts`, `client/src/styles.css` — mount modal once in `Root`, render `VoiceNavButton` in all 4 top-right headers, tighten narrow mobile header gap, update Privacy Read-aloud wording and stamp date.

---

### Task 1: Corpus Authenticity Ingestion Fixes + Bitcoin Whitepaper Fetcher & Pin

**Files:**
- Modify: `server/scripts/fetch-satoshi-corpus.mjs`
- Modify: `server/scripts/privateEmails.mjs`
- Create: `server/scripts/fetch-satoshi-whitepaper.mjs`
- Modify: `server/package.json`
- Modify: `package.json`
- Refresh: `server/data/satoshi-corpus.json`
- Create: `server/data/satoshi-whitepaper.json`

**Interfaces:**
- Produces:
  - Cleaned `server/data/satoshi-corpus.json` (zero non-Satoshi BitcoinTalk `Repost:` threads, decoded `&gt;` before `>` quote stripping, properly extracted Satoshi replies in Mike Hearn threads, truncated Malmi forward blocks).
  - Pinned `server/data/satoshi-whitepaper.json` with schema:
    ```ts
    {
      pin: { repo: string; commit: string; fetchedAt: string; sections: number },
      documents: Array<{
        id: string;        // 'whitepaper-abstract' | 'whitepaper-1' .. 'whitepaper-12'
        kind: 'whitepaper';
        title: string;     // 'Bitcoin Whitepaper — Abstract' | 'Bitcoin Whitepaper — 1. Introduction' ...
        date: '2008-10-31T18:10:00Z';
        url: 'https://satoshi.nakamotoinstitute.org/bitcoin-whitepaper/';
        text: string;
      }>
    }
    ```

- [ ] **Step 1: Fix `server/scripts/fetch-satoshi-corpus.mjs`**

Update `cleanText()` so HTML quote-divs are stripped and entities decoded *before* filtering out `>` lines, and exclude BitcoinTalk `Repost:` posts whose body dumps another author's thread (`post-bitcointalk-6`, `7`, `10`, `12` or any `Repost:` containing `---` / `Posted:` author headers):

```js
/** Strip quoted parent lines, signatures and mailing-list chrome; keep Satoshi's words. */
function cleanText(text) {
  const decoded = htmlToText(
    stripQuotedReplies(String(text))
      .replace(/Satoshi Nakamoto\s*(https?:\/\/\S+)?\s*$/m, '')
      .replace(/The Cryptography Mailing List[\s\S]*$/m, ''),
  );
  const lines = decoded.split('\n');
  const kept = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('>')) continue;
    if (/^-{5,}/.test(trimmed)) break; // mailing-list footer marker
    kept.push(line);
  }
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

const OTHER_AUTHOR_REPOST_IDS = new Set([6, 7, 10, 12]);

function isOtherAuthorRepost(post) {
  const title = String(post.subject ?? '');
  if (!/^Repost:/i.test(title)) return false;
  if (OTHER_AUTHOR_REPOST_IDS.has(Number(post.satoshi_id))) return true;
  const raw = String(post.text ?? '');
  return /^-{4,}|Posted:\s*(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)/im.test(raw);
}
```

In the `for (const p of posts)` loop, skip when `isOtherAuthorRepost(p)` is true.

- [ ] **Step 2: Fix `server/scripts/privateEmails.mjs`**

Add three clean helpers inside `server/scripts/privateEmails.mjs`:

1. `stripForwardedTail(text)`: truncates at forward delimiters (`/^-{4,}\s*Original Message\s*-{4,}/im`, `/^Begin forwarded message:/im`, `/^-{5,}\s*Forwarded message/im`). Apply inside `cleanText(text)` *before* returning (and decode HTML first, removing `<wbr>` tags cleanly so addresses/URLs stay intact).
2. `extractOverflowDiv(part)`: locates `<div\s+style="overflow:\s*hidden[^"]*"[^>]*>` and scans forward tracking `<div>` / `</div>` nesting depth to extract the full message body `<div>` (instead of stopping at the first nested `</font>`!).
3. `stripHearnQuotes(html)`: removes all nested `<blockquote ...>...</blockquote>` blocks (depth-tracked), removes `[Quoted text hidden]` `<div style='padding:5 0'>...</div>` markers, removes `<wbr>`, and after `htmlToText` drops standalone `"Mike Hearn wrote:"` / `"On ... wrote:"` attribution lines.

Verify `cleanText(text)`:
```js
function stripForwardedTail(text) {
  const match = text.match(
    /(?:^|\n)\s*(?:-{4,}\s*(?:Original|Forwarded)\s+Message\s*-{4,}|Begin forwarded message:)/i,
  );
  return match && match.index !== undefined ? text.slice(0, match.index) : text;
}

function stripBalancedTag(html, openRe, tagName) {
  const tagRe = new RegExp(`<\\/?${tagName}(?=[\\s/>])[^>]*>`, 'gi');
  const closeRe = new RegExp(`^<\\/${tagName}\\s*>$`, 'i');
  let result = '';
  let cursor = 0;
  let depth = 0;
  let m;
  while ((m = tagRe.exec(html)) !== null) {
    if (depth === 0) {
      if (openRe.test(m[0])) {
        result += html.slice(cursor, m.index);
        depth = 1;
      }
    } else if (!closeRe.test(m[0])) {
      depth++;
    } else if (--depth === 0) {
      cursor = tagRe.lastIndex;
    }
  }
  if (depth === 0) result += html.slice(cursor);
  return result;
}

function extractOverflowDiv(part) {
  const open = part.match(/<div\s+style="overflow:\s*hidden[^"]*"[^>]*>/i);
  if (!open || open.index === undefined) return '';
  const start = open.index + open[0].length;
  const tagRe = /<\/?div(?=[\s/>])[^>]*>/gi;
  tagRe.lastIndex = start;
  let depth = 1;
  let m;
  while ((m = tagRe.exec(part)) !== null) {
    if (/^<\/div/i.test(m[0])) {
      depth -= 1;
      if (depth === 0) return part.slice(start, m.index);
    } else {
      depth += 1;
    }
  }
  return part.slice(start);
}

function cleanHearnBody(html) {
  const noQuotes = stripBalancedTag(html, /^<blockquote\b/i, 'blockquote')
    .replace(/<div[^>]*>\s*<font[^>]*>\s*\[Quoted text hidden\]\s*<\/font>\s*<\/div>/gi, '')
    .replace(/<wbr\s*\/?>/gi, '');
  const text = htmlToText(noQuotes);
  return text
    .split('\n')
    .filter((line) => {
      const t = line.trim();
      if (t.startsWith('>')) return false;
      if (/^\[Quoted text hidden\]$/i.test(t)) return false;
      if (/^(?:Mike Hearn|On .+?) wrote:\s*$/i.test(t)) return false;
      return true;
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
```
And in `cleanText(text)`:
```js
function cleanText(text) {
  const decoded = htmlToText(String(text).replace(/<wbr\s*\/?>/gi, ''));
  const withoutForwards = stripForwardedTail(decoded);
  const lines = withoutForwards.split('\n');
  const kept = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('>')) continue;
    if (/^\[Quoted text hidden\]/i.test(trimmed)) continue;
    kept.push(line);
  }
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
```
In `fetchHearn()`, extract `const rawBody = extractOverflowDiv(part);` and pass `cleanHearnBody(rawBody)` to `toDoc(...)`.

- [ ] **Step 3: Create `server/scripts/fetch-satoshi-whitepaper.mjs`**

Create `server/scripts/fetch-satoshi-whitepaper.mjs` fetching `server/content/library/bitcoin.en.md` from `NakamotoInstitute/nakamotoinstitute.org`:

```js
/**
 * Pins the canonical 31 October 2008 Bitcoin whitepaper from the Nakamoto Institute
 * archive (github.com/NakamotoInstitute/nakamotoinstitute.org) into
 * server/data/satoshi-whitepaper.json as 13 prose sections (Abstract + Sections 1–12).
 *
 * The References bibliography is omitted so only Satoshi Nakamoto's own prose is indexed.
 * Usage: node scripts/fetch-satoshi-whitepaper.mjs
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = 'NakamotoInstitute/nakamotoinstitute.org';
const API = `https://api.github.com/repos/${REPO}`;
const RAW = `https://raw.githubusercontent.com/${REPO}/master/server/content/library/bitcoin.en.md`;
const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'data', 'satoshi-whitepaper.json');
const WHITEPAPER_URL = 'https://satoshi.nakamotoinstitute.org/bitcoin-whitepaper/';
const WHITEPAPER_DATE = '2008-10-31T18:10:00Z';

const HEADERS = {
  'User-Agent': 'ask-satoshi-whitepaper-fetch',
  Accept: 'application/vnd.github+json',
};

const NAMED_ENTITIES = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
  ndash: '\u2013', mdash: '\u2014', hellip: '\u2026',
  lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201C', rdquo: '\u201D',
};

function decodeEntities(s) {
  return s
    .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&([a-z]+);/gi, (m, name) => NAMED_ENTITIES[name.toLowerCase()] ?? m);
}

/** Convert a whitepaper section body to clean spoken-ready prose (no figures, footnotes, or code/LaTeX blocks). */
function cleanSectionText(raw) {
  return decodeEntities(
    raw
      .replace(/\r/g, '')
      .replace(/<figure\b[\s\S]*?<\/figure>/gi, '\n')
      .replace(/<pre\b[\s\S]*?<\/pre>/gi, '\n')
      .replace(/```[\s\S]*?```/g, '\n')
      .replace(/\$\$[\s\S]*?\$\$/g, '\n')
      .replace(/<sup\b[^>]*>[\s\S]*?<\/sup>/gi, '')
      .replace(/\[\^?\d+\]/g, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/<\/?(?:p|li|ol|ul|br|div)(?=[\s/>])[^>]*>/gi, '\n')
      .replace(/<\/?(?:a|em|strong|b|i|span|code|img)(?=[\s/>])[^>]*>/gi, '')
      .replace(/\$([^$\n]+)\$/g, (_m, inner) =>
        inner
          .replace(/\\(?:text|mathrm)\{([^}]+)\}/g, '$1')
          .replace(/\\cdot|\\times/g, ' times ')
          .replace(/\\le/g, ' <= ')
          .replace(/\\ge/g, ' >= ')
          .replace(/\\[a-z]+/gi, ' ')
          .replace(/[{}]/g, '')
          .replace(/\s+/g, ' ')
          .trim(),
      )
      .replace(/\*([^*]+)\*/g, '$1')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
  );
}

function parseWhitepaper(markdown) {
  const withoutFrontmatter = markdown.replace(/^---[\s\S]*?---\s*/, '');
  const headingRe = /<h2\s+id="([^"]+)"[^>]*>[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>[\s\S]*?<\/h2>/gi;
  const headings = [];
  let m;
  while ((m = headingRe.exec(withoutFrontmatter)) !== null) {
    headings.push({
      slug: m[1].trim().toLowerCase(),
      heading: decodeEntities(m[2].replace(/<[^>]+>/g, '').trim()),
      start: m.index,
      bodyStart: headingRe.lastIndex,
    });
  }

  const documents = [];
  for (let i = 0; i < headings.length; i++) {
    const cur = headings[i];
    if (cur.slug === 'references') continue;
    const end = i + 1 < headings.length ? headings[i + 1].start : withoutFrontmatter.length;
    const text = cleanSectionText(withoutFrontmatter.slice(cur.bodyStart, end));
    if (text.length < 40) continue;
    const numMatch = /^(\d+)\.\s+/.exec(cur.heading);
    const id = cur.slug === 'abstract' ? 'whitepaper-abstract' : numMatch ? `whitepaper-${numMatch[1]}` : `whitepaper-${cur.slug}`;
    documents.push({
      id,
      kind: 'whitepaper',
      title: `Bitcoin Whitepaper — ${cur.heading}`,
      date: WHITEPAPER_DATE,
      url: `${WHITEPAPER_URL}#${cur.slug}`,
      text,
    });
  }
  return documents;
}

async function main() {
  const commitRes = await fetch(`${API}/commits/master`, { headers: HEADERS });
  if (!commitRes.ok) throw new Error(`GitHub commits API failed: ${commitRes.status}`);
  const commit = await commitRes.json();

  const mdRes = await fetch(RAW, { headers: HEADERS });
  if (!mdRes.ok) throw new Error(`GET ${RAW} failed: ${mdRes.status}`);
  const markdown = await mdRes.text();

  const documents = parseWhitepaper(markdown);
  if (documents.length !== 13) {
    throw new Error(`Expected 13 whitepaper sections (Abstract + 1–12), got ${documents.length}`);
  }

  const payload = {
    pin: {
      repo: REPO,
      commit: commit.sha,
      fetchedAt: new Date().toISOString(),
      sections: documents.length,
    },
    documents,
  };

  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, `${JSON.stringify(payload, null, 2)}\n`);
  console.log(`[fetch-whitepaper] wrote ${OUT} — ${documents.length} sections (${commit.sha.slice(0, 7)})`);
}

main().catch((err) => {
  console.error(`[fetch-whitepaper] failed: ${err.message}`);
  process.exit(1);
});
```

- [ ] **Step 4: Wire scripts in `server/package.json` and root `package.json`**

Add `"fetch-whitepaper": "node scripts/fetch-satoshi-whitepaper.mjs"` to `server/package.json` and `"fetch-whitepaper": "npm --prefix server run fetch-whitepaper"` to root `package.json`.

- [ ] **Step 5: Run both fetch scripts and verify output**

Run:
```powershell
npm --prefix server run fetch-corpus; if ($LASTEXITCODE -eq 0) { npm --prefix server run fetch-whitepaper }
```
Verify:
- `server/data/satoshi-corpus.json` no longer contains `post-bitcointalk-6`, `7`, `10`, `12`, has zero lines starting with `>`, zero `-------- Original Message --------`, zero `[Quoted text hidden]`, and `email-private-hearn-5-4` starts with `"I've moved on to other things."`.
- `server/data/satoshi-whitepaper.json` contains exactly 13 sections (`whitepaper-abstract`, `whitepaper-1` .. `whitepaper-12`).
- Run existing corpus & activity tests:
  `npm --prefix server exec vitest -- run src/satoshiCorpus.test.ts src/satoshiActivity.test.ts`
  Expected: PASS.

- [ ] **Step 6: Commit Task 1**

```powershell
git add server/scripts/fetch-satoshi-corpus.mjs server/scripts/privateEmails.mjs server/scripts/fetch-satoshi-whitepaper.mjs server/package.json package.json server/data/satoshi-corpus.json server/data/satoshi-whitepaper.json; if ($LASTEXITCODE -eq 0) { git commit -m "Clean Satoshi corpus ingest and pin Bitcoin whitepaper sections" }
```

---

### Task 2: Server TTS Text Sanitisation & `/api/tts/speak` Hardening

**Files:**
- Create: `server/src/tts/sanitize.ts`
- Create: `server/src/tts/sanitize.test.ts`
- Modify: `server/src/tts/routes.ts`
- Modify: `server/src/tts/routes.test.ts`

**Interfaces:**
- Produces (`server/src/tts/sanitize.ts`):
  - `export const SSML_TAG_PATTERN: RegExp` (non-global test regex)
  - `export function sanitizeTtsText(raw: string): string`
  - `export function validateSpeakText(text: string): { ok: true } | { ok: false; reason: 'empty' | 'control-chars' | 'ssml-tags' }`
- Consumes: `server/src/tts/routes.ts` (`handleSpeak`).

- [ ] **Step 1: Write failing tests in `server/src/tts/sanitize.test.ts`**

```ts
import { describe, expect, it } from 'vitest';
import { sanitizeTtsText, validateSpeakText } from './sanitize.js';

describe('sanitizeTtsText', () => {
  it('normalises CRLF/CR line endings and collapses excessive blank lines', () => {
    expect(sanitizeTtsText('Hello\r\n\r\n\r\nworld\r!')).toBe('Hello\n\nworld\n!');
  });

  it('strips ASCII control characters and Unicode zero-width/bidi characters', () => {
    expect(sanitizeTtsText('Pay\u0000 \u200Bdirect\u202Ely\uFEFF\u0007.')).toBe('Pay directly.');
  });

  it('strips SSML/XML directive tags whilst preserving ordinary maths comparisons', () => {
    expect(sanitizeTtsText('<speak><break time="1s"/>If x < y and y > 0</speak>')).toBe('If x < y and y > 0');
    expect(sanitizeTtsText('<audio src="https://evil.test/a.mp3"/>Bitcoin')).toBe('Bitcoin');
    expect(sanitizeTtsText('<prosody rate="fast">Peer to peer</prosody>')).toBe('Peer to peer');
  });

  it('returns empty string for whitespace-only input', () => {
    expect(sanitizeTtsText('   \n\t  ')).toBe('');
  });
});

describe('validateSpeakText', () => {
  it('accepts ordinary prose, newlines, tabs, and maths comparisons', () => {
    expect(validateSpeakText('A peer-to-peer system.\n\tWhere x < y and y > 0.')).toEqual({ ok: true });
  });

  it('rejects whitespace-only text', () => {
    expect(validateSpeakText('   \n\t  ')).toEqual({ ok: false, reason: 'empty' });
  });

  it('rejects ASCII control characters (NUL, BEL, ESC)', () => {
    expect(validateSpeakText('Hello\u0000world')).toEqual({ ok: false, reason: 'control-chars' });
    expect(validateSpeakText('Hello\u001b[31mred')).toEqual({ ok: false, reason: 'control-chars' });
  });

  it('rejects raw SSML tags', () => {
    expect(validateSpeakText('<speak>Hello</speak>')).toEqual({ ok: false, reason: 'ssml-tags' });
    expect(validateSpeakText('Hi <break time="500ms"/> there')).toEqual({ ok: false, reason: 'ssml-tags' });
    expect(validateSpeakText('<AUDIO src="x">hi</AUDIO>')).toEqual({ ok: false, reason: 'ssml-tags' });
  });

  it('guarantees any non-empty sanitised string passes validation', () => {
    const dirty = '<speak><prosody pitch="high">Hello\u0000\u202E</prosody>\r\n\r\n\r\nworld < 2</speak>';
    const clean = sanitizeTtsText(dirty);
    expect(clean).toBe('Hello\n\nworld < 2');
    expect(validateSpeakText(clean)).toEqual({ ok: true });
  });
});
```

- [ ] **Step 2: Run test to verify RED**

Run: `npm --prefix server exec vitest -- run src/tts/sanitize.test.ts`
Expected: FAIL (module `./sanitize.js` not found).

- [ ] **Step 3: Implement `server/src/tts/sanitize.ts`**

```ts
/**
 * Deterministic text normalisation and validation for paid TTS synthesis.
 * Keeps client and server character counts aligned and blocks SSML / control-character
 * injection before Resemble AI or payment verification is invoked.
 */

const SSML_TAG_SOURCE =
  '<\\/?(?:speak|break|audio|prosody|emphasis|say-as|sub|phoneme|voice|lang|s|p|mark|desc|lexicon|metadata|resemble)(?=[\\s/>])[^>]*>';

export const SSML_TAG_PATTERN = new RegExp(SSML_TAG_SOURCE, 'i');
const SSML_TAG_GLOBAL = new RegExp(SSML_TAG_SOURCE, 'gi');

// ASCII C0/DEL controls except \t (0x09), \n (0x0A), \r (0x0D).
const ASCII_CONTROL_PATTERN = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;
const ASCII_CONTROL_GLOBAL = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

// Zero-width and Unicode bidi override characters.
const INVISIBLE_CONTROL_GLOBAL = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

export function sanitizeTtsText(raw: string): string {
  return String(raw)
    .replace(/\r\n?/g, '\n')
    .replace(ASCII_CONTROL_GLOBAL, '')
    .replace(INVISIBLE_CONTROL_GLOBAL, '')
    .replace(SSML_TAG_GLOBAL, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export type SpeakTextValidation =
  | { ok: true }
  | { ok: false; reason: 'empty' | 'control-chars' | 'ssml-tags' };

export function validateSpeakText(text: string): SpeakTextValidation {
  if (text.trim().length === 0) return { ok: false, reason: 'empty' };
  if (ASCII_CONTROL_PATTERN.test(text)) return { ok: false, reason: 'control-chars' };
  if (SSML_TAG_PATTERN.test(text)) return { ok: false, reason: 'ssml-tags' };
  return { ok: true };
}
```

- [ ] **Step 4: Run `sanitize.test.ts` to verify GREEN**

Run: `npm --prefix server exec vitest -- run src/tts/sanitize.test.ts`
Expected: PASS.

- [ ] **Step 5: Add failing route tests in `server/src/tts/routes.test.ts` and wire `validateSpeakText` in `server/src/tts/routes.ts`**

Add tests in `server/src/tts/routes.test.ts` verifying that `POST /api/tts/speak` returns `400 TTS_BAD_INPUT` and does **not** call `verifyPayment` when `text` is:
- whitespace-only (`'     '`, matching `quote.chars = 5`),
- contains a control character (`'hi\u0000!'`, matching `quote.chars = 4`),
- contains raw SSML (`'<speak>hi</speak>'`, matching `quote.chars = 17`).

Run `npm --prefix server exec vitest -- run src/tts/routes.test.ts` → confirm RED on the new tests.

Then update `server/src/tts/routes.ts` inside `handleSpeak()`, right after the `text.length !== quote.chars` check (and **before** `deps.treasury.verifyPayment`):
```ts
const textCheck = validateSpeakText(text);
if (!textCheck.ok) {
  jsonError(res, 400, 'TTS_BAD_INPUT', 'Text is empty or contains unsupported control or markup tags.');
  return;
}
```

Run `npm --prefix server exec vitest -- run src/tts/` → confirm ALL TTS server tests PASS.

- [ ] **Step 6: Commit Task 2**

```powershell
git add server/src/tts/sanitize.ts server/src/tts/sanitize.test.ts server/src/tts/routes.ts server/src/tts/routes.test.ts; if ($LASTEXITCODE -eq 0) { git commit -m "Harden TTS speak input against empty, control-char, and SSML payloads" }
```

---

### Task 3: Verified Satoshi Quote Search Module & `/api/quotes` Endpoint

**Files:**
- Create: `server/src/quotes/authenticity.ts`
- Create: `server/src/quotes/authenticity.test.ts`
- Create: `server/src/quotes/index.ts`
- Create: `server/src/quotes/index.test.ts`
- Create: `server/src/quotes/routes.ts`
- Create: `server/src/quotes/routes.test.ts`
- Modify: `server/src/index.ts`

**Interfaces:**
- Consumes: `sanitizeTtsText` from `../tts/sanitize.js`, `htmlToText` / `stripQuotedReplies` from `../htmlText.js`, `server/data/satoshi-corpus.json`, `server/data/satoshi-whitepaper.json`.
- Produces:
  - `export type QuoteKind = 'quote' | 'whitepaper' | 'post' | 'email';`
  - `export type QuoteKindFilter = 'all' | QuoteKind;`
  - `export interface VerifiedQuoteRecord { id: string; kind: QuoteKind; sourceLabel: string; title: string; date: string; url: string; text: string; chars: number; }`
  - `export interface QuoteSearchResult { total: number; hasMore: boolean; items: Array<VerifiedQuoteRecord & { excerpt: string }>; }`
  - `export class SatoshiQuoteIndex { search(opts: { q?: string; kind?: QuoteKindFilter; limit?: number; offset?: number }): QuoteSearchResult; readonly size: number; }`
  - `export function loadQuoteIndex(paths?: { corpusPath?: string; whitepaperPath?: string }): SatoshiQuoteIndex`
  - `export function createQuotesRouter(index: SatoshiQuoteIndex, opts?: { rateLimitPerMin?: number }): Router`

- [ ] **Step 1: Write failing tests in `server/src/quotes/authenticity.test.ts`**

Write tests covering:
1. Excludes denylisted IDs (`post-bitcointalk-6`, `7`, `10`, `12`, `email-private-malmi-3`) and any `Repost:` containing `Posted:` / `---` author headers.
2. Strips residual `>` quoted lines, `-------- Original Message --------` forward tails, `[Quoted text hidden]`, and standalone `"Hal Finney wrote:"` / `"On ... wrote:"` / leading `"From: Nicholas Bohm ..."` attribution lines.
3. Validates `url` against allow-listed `https://` archive hosts (`satoshi.nakamotoinstitute.org`, `mmalmi.github.io`, `plan99.net`, `github.com`), falling back to `https://satoshi.nakamotoinstitute.org/` for `javascript:` or unknown hosts.
4. Maps `sourceLabel` accurately across all 11 source ID patterns.
5. **Real-data integrity assertion**: reads the actual pinned `server/data/satoshi-corpus.json` and `server/data/satoshi-whitepaper.json` through `filterAuthenticRecords()` and asserts:
   - At least 850 verified records (including all 13 whitepaper sections and 160+ curated quotes).
   - Zero records with denylisted IDs (`post-bitcointalk-6`, `7`, `10`, `12`, `email-private-malmi-3`).
   - Zero records containing `-------- Original Message --------`, `[Quoted text hidden]`, or any line starting with `>`.
   - Zero records containing known Mike Hearn quoted sentences (`"are you planning on rejoining the community"`, `"I reached the same conclusions about client only nodes"`, `"release BitCoinJ under the Google name"`).
   - `email-private-hearn-5-4` IS present and contains `"I've moved on to other things"`.

Run `npm --prefix server exec vitest -- run src/quotes/authenticity.test.ts` → confirm RED.

- [ ] **Step 2: Implement `server/src/quotes/authenticity.ts`**

Implement `filterAuthenticRecords(rawDocs)` and `sourceLabelFor(id, kind)` cleanly using `stripQuotedReplies`, `htmlToText`, and `sanitizeTtsText`.
Allow-listed hosts: `new Set(['satoshi.nakamotoinstitute.org', 'mmalmi.github.io', 'plan99.net', 'github.com'])`.
Denylisted IDs: `new Set(['post-bitcointalk-6', 'post-bitcointalk-7', 'post-bitcointalk-10', 'post-bitcointalk-12', 'email-private-malmi-3'])`.
Also guard against known mis-parsed Hearn quote openings as defence-in-depth if an un-refreshed file were ever loaded.
Drop any record whose cleaned text is `< 25` characters.

Run `npm --prefix server exec vitest -- run src/quotes/authenticity.test.ts` → confirm GREEN.

- [ ] **Step 3: Write failing tests in `server/src/quotes/index.test.ts` and implement `server/src/quotes/index.ts`**

Test cases in `server/src/quotes/index.test.ts`:
1. Empty query with `kind: 'all'` returns curated quotes first, then whitepaper sections in canonical order (`whitepaper-abstract`, `whitepaper-1` .. `whitepaper-12`), then posts/emails newest-first.
2. Empty query with `kind: 'whitepaper'` returns sections in canonical order (`Abstract`, `1`, `2`, ...).
3. Exact phrase search (`"If you don't believe me"`) ranks the exact matching quote at position 0.
4. `kind` filtering restricts results strictly to the requested category.
5. Pagination (`limit`, `offset`, `total`, `hasMore`) returns accurate slices and flags.
6. Excerpt centres cleanly around the first matched term (≤ 240 chars) with ellipsis when truncated.
7. `loadQuoteIndex()` loads the real pinned files and finds `"peer-to-peer"` across whitepaper + quotes.

Run `npm --prefix server exec vitest -- run src/quotes/index.test.ts` → confirm RED.

Implement `server/src/quotes/index.ts`:
- Uses literal `join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'satoshi-corpus.json')` and literal `join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'satoshi-whitepaper.json')` inside `loadQuoteIndex()` for `@vercel/nft`.
- Builds `MiniSearch` over `title` and `text` (`boost: { title: 3 }`, `prefix: true`, `fuzzy: 0.1`), plus exact case-insensitive substring boost (`+40` on `text`, `+60` on `title`) and slight tie-break boost for `quote` (`+3`) / `whitepaper` (`+2`) when `kind === 'all'`.
- Returns `excerpt` centred around first match (~220 chars).

Run `npm --prefix server exec vitest -- run src/quotes/index.test.ts` → confirm GREEN.

- [ ] **Step 4: Write failing tests in `server/src/quotes/routes.test.ts`, implement `server/src/quotes/routes.ts`, and mount in `server/src/index.ts`**

Test cases in `server/src/quotes/routes.test.ts`:
1. `GET /api/quotes` with no params returns `200`, default `limit: 15`, `items`, `total`, `hasMore`.
2. `GET /api/quotes?q=timestamp&kind=whitepaper&limit=5&offset=0` returns filtered whitepaper matches.
3. Invalid `kind=bogus`, `limit=99`, `offset=-1`, or `q` > 200 chars returns `400 { error: { code: 'QUOTES_BAD_INPUT' } }`.
4. Dedicated rate limiter triggers `429 { error: { code: 'RATE_LIMITED' } }` after configured per-minute threshold (tested with `rateLimitPerMin: 2` injected in test).

Run `npm --prefix server exec vitest -- run src/quotes/routes.test.ts` → confirm RED.

Implement `server/src/quotes/routes.ts`:
- Independent `rateLimit({ windowMs: 60_000, limit: opts?.rateLimitPerMin ?? 90, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: { code: 'RATE_LIMITED', message: 'Too many quote searches. Please wait a moment.' } } })`.
- Zod query validation (`q` trimmed string max 200, `kind` enum `'all' | 'quote' | 'whitepaper' | 'post' | 'email'`, `limit` coerced int 1..30 default 15, `offset` coerced int 0..1000 default 0).
- Zero logging of `q`.

Mount in `server/src/index.ts`:
- Import `{ createQuotesRouter, loadQuoteIndex } from './quotes/index.js'` (export `createQuotesRouter` from `server/src/quotes/routes.ts` or re-export cleanly).
- At boot alongside `const tts = assembleTts();`: `const quoteIndex = loadQuoteIndex();`.
- Right next to `app.use('/api/tts', tts.router);`: `app.use('/api/quotes', createQuotesRouter(quoteIndex));`.

Run `npm --prefix server exec vitest -- run src/quotes/` and `npm --prefix server run typecheck` → confirm GREEN.

- [ ] **Step 5: Commit Task 3**

```powershell
git add server/src/quotes/authenticity.ts server/src/quotes/authenticity.test.ts server/src/quotes/index.ts server/src/quotes/index.test.ts server/src/quotes/routes.ts server/src/quotes/routes.test.ts server/src/index.ts; if ($LASTEXITCODE -eq 0) { git commit -m "Add verified Satoshi quote search index and /api/quotes endpoint" }
```

---

### Task 4: Client TTS Text/Pricing Helpers, Quote API Client, Paid Clip History & ReadAloud Parity

**Files:**
- Create: `client/src/lib/ttsText.ts`
- Create: `client/src/lib/ttsText.test.ts`
- Create: `client/src/lib/quotes.ts`
- Create: `client/src/lib/voiceHistory.ts`
- Create: `client/src/lib/voiceHistory.test.ts`
- Modify: `client/src/lib/tts.ts`
- Modify: `client/src/components/ReadAloudButton.tsx`
- Modify: `client/src/components/ReadAloudPayModal.tsx`

**Interfaces:**
- Produces (`client/src/lib/ttsText.ts`):
  - `export function sanitizeTtsText(raw: string): string`
  - `export function estimateTtsSatoshis(chars: number, bsvUsd: number): number`
  - `export function formatSats(satoshis: number): string`
  - `export function formatUsd(satoshis: number, bsvUsd: number): string`
  - `export function formatEstimatedLength(chars: number, secondsPerThousand: number): string`
- Produces (`client/src/lib/quotes.ts`):
  - `export type QuoteKind = 'quote' | 'whitepaper' | 'post' | 'email';`
  - `export type QuoteKindFilter = 'all' | QuoteKind;`
  - `export interface SatoshiQuoteItem { id: string; kind: QuoteKind; sourceLabel: string; title: string; date: string; url: string; excerpt: string; text: string; chars: number; }`
  - `export interface QuotesPage { total: number; hasMore: boolean; items: SatoshiQuoteItem[]; }`
  - `export function fetchQuotes(opts: { q?: string; kind?: QuoteKindFilter; limit?: number; offset?: number; signal?: AbortSignal }): Promise<QuotesPage>`
- Produces (`client/src/lib/voiceHistory.ts`):
  - `export interface VoiceClip { id: string; purchaseId: string; audioUrl: string; snippet: string; sourceLabel: string; chars: number; durationSeconds?: number; createdAt: number; }`
  - `export const VOICE_HISTORY_MAX = 20;`
  - `export function loadVoiceHistory(storage?: Pick<Storage, 'getItem'>): VoiceClip[]`
  - `export function saveVoiceClip(clip: Omit<VoiceClip, 'id' | 'createdAt'> & { createdAt?: number }, storage?: Pick<Storage, 'getItem' | 'setItem'>): VoiceClip[]`
  - `export function removeVoiceClip(id: string, storage?: Pick<Storage, 'getItem' | 'setItem'>): VoiceClip[]`
- Modifies (`client/src/lib/tts.ts`):
  - `export interface TtsSpeakResult { purchaseId: string; audioUrl: string; durationSeconds?: number; }`
  - `payAndSpeak(...)` returns `Promise<TtsSpeakResult>`.

- [ ] **Step 1: Write failing tests in `client/src/lib/ttsText.test.ts` and `client/src/lib/voiceHistory.test.ts`**

`client/src/lib/ttsText.test.ts`:
- Parity test importing `quoteSatoshis` from `../../../server/src/tts/pricing.js` (or asserting exact known outputs across `chars = 1, 50, 99, 100, 101, 1000, 2400, 12000` at `bsvUsd = 15, 20, 47.5`) verifying `estimateTtsSatoshis` matches `quoteSatoshis` bit-for-bit!
- Parity test verifying `sanitizeTtsText` strips control chars, zero-width/bidi chars, and SSML tags whilst preserving normal prose and `x < y`.
- Formatter tests for `formatSats`, `formatUsd`, and `formatEstimatedLength`.

`client/src/lib/voiceHistory.test.ts`:
- Round-trip save & load using an in-memory `Storage` stub.
- Rejects any stored entry whose `audioUrl` does not match `/^\/api\/tts\/audio\/p_[A-Za-z0-9_-]+$/` (e.g. `javascript:alert(1)`, `https://evil.example/a.mp3`, `/api/tts/audio/../../secret`).
- Enforces `VOICE_HISTORY_MAX = 20` (evicts oldest).
- Deduplicates by `purchaseId`.
- Removes by `id`.
- Recovers gracefully from malformed JSON or throwing `storage.getItem`/`setItem`.

Run: `npm --prefix server exec vitest -- run ../client/src/lib/ttsText.test.ts ../client/src/lib/voiceHistory.test.ts` → confirm RED.

- [ ] **Step 2: Implement `client/src/lib/ttsText.ts`, `client/src/lib/voiceHistory.ts`, and `client/src/lib/quotes.ts`**

- `client/src/lib/ttsText.ts`: exact mirror of `server/src/tts/sanitize.ts` and `server/src/tts/pricing.ts` (`COST_USD_PER_1000_CHARS = 0.04`, `PRICE_MULTIPLIER = 2.5`, `RATE_BUFFER = 0.9`, `MIN_BILLED_CHARS = 100`; returns `0` when `chars <= 0` or `!Number.isFinite(bsvUsd) || bsvUsd <= 0`).
- `client/src/lib/voiceHistory.ts`: key `'ask-satoshi:voice-clips:v1'`, validates `AUDIO_URL_RE = /^\/api\/tts\/audio\/p_[A-Za-z0-9_-]+$/`, snippet trimmed to ≤ 140 chars.
- `client/src/lib/quotes.ts`: fetches `/api/quotes?q=...&kind=...&limit=...&offset=...` with `AbortSignal`, parses error messages cleanly (`QUOTES_BAD_INPUT`, `RATE_LIMITED`), validates item shape and ensures `url.startsWith('https://')`.

Run: `npm --prefix server exec vitest -- run ../client/src/lib/ttsText.test.ts ../client/src/lib/voiceHistory.test.ts` → confirm GREEN.

- [ ] **Step 3: Update `client/src/lib/tts.ts`, `client/src/components/ReadAloudButton.tsx`, and `client/src/components/ReadAloudPayModal.tsx`**

- In `client/src/lib/tts.ts`: parse `purchaseId` (falling back to extracting trailing segment of `audioUrl`) and optional finite `durationSeconds` from `POST /api/tts/speak` response and return `{ purchaseId, audioUrl, durationSeconds }`.
- In `client/src/components/ReadAloudButton.tsx`: change `const plain = useMemo(() => sanitizeTtsText(renderPlainText(text)), [text]);`.
- In `client/src/components/ReadAloudPayModal.tsx`: replace local `formatSats`, `formatUsd`, `formatEstimatedLength` with imports from `../lib/ttsText`.

Run `npm run typecheck` and `npm test` → confirm GREEN.

- [ ] **Step 4: Commit Task 4**

```powershell
git add client/src/lib/ttsText.ts client/src/lib/ttsText.test.ts client/src/lib/quotes.ts client/src/lib/voiceHistory.ts client/src/lib/voiceHistory.test.ts client/src/lib/tts.ts client/src/components/ReadAloudButton.tsx client/src/components/ReadAloudPayModal.tsx; if ($LASTEXITCODE -eq 0) { git commit -m "Add client TTS text/pricing helpers, quote client, and local clip history" }
```

---

### Task 5: Voice Studio Modal UI, Quote Browser, History List & Responsive Styles

**Files:**
- Modify: `client/src/components/icons.tsx`
- Create: `client/src/components/VoiceQuoteBrowser.tsx`
- Create: `client/src/components/VoiceHistoryList.tsx`
- Create: `client/src/components/VoiceStudioModal.tsx`
- Create: `client/src/voiceStudio.css`

**Interfaces:**
- Consumes: `tts.ts`, `ttsText.ts`, `ttsVoice.ts`, `quotes.ts`, `voiceHistory.ts`, `ReadAloudPlayer.tsx`, `icons.tsx`.
- Produces:
  - `VoiceWaveIcon` and `SearchIcon` in `client/src/components/icons.tsx`.
  - `export function VoiceStudioModal(props: { open: boolean; onClose: () => void; returnFocusRef: RefObject<HTMLElement | null>; }): JSX.Element | null`.

- [ ] **Step 1: Add `VoiceWaveIcon` and `SearchIcon` to `client/src/components/icons.tsx`**

Match existing `base(props)` 24×24 stroke-2 inline SVG style:
- `VoiceWaveIcon`: crisp 5-bar audio waveform (`M3 10v4`, `M7 7v10`, `M12 4v16`, `M17 7v10`, `M21 10v4`).
- `SearchIcon`: magnifying glass (`circle cx="11" cy="11" r="7"`, `path d="m20 20-3.5-3.5"`).

- [ ] **Step 2: Create `client/src/components/VoiceQuoteBrowser.tsx`**

Props:
```ts
interface Props {
  bsvUsd: number;
  maxChars: number;
  onSelectQuote: (item: SatoshiQuoteItem) => void;
}
```
Behaviour:
- Search input with `SearchIcon`, clear (`CloseIcon`) button, 250ms debounce, and `AbortController` cancelling previous requests.
- Source filter pills (`All`, `Curated quotes`, `Whitepaper`, `Forum posts`, `Emails`) mapping to `all | quote | whitepaper | post | email`.
- Automatically loads browsable quotes on mount (empty query).
- Result cards displaying:
  - `sourceLabel` pill + formatted date (`en-GB`, e.g. `29 Jul 2010` or `31 Oct 2008`)
  - Title (omitting redundant `"Quoted remark"` heading if `kind === 'quote'`, letting the quote excerpt lead cleanly)
  - Plain text `excerpt`
  - Metadata footer: `N chars`, estimated satoshis (`estimateTtsSatoshis(item.chars, bsvUsd)`), over-limit hint (`Trim in editor`) if `item.chars > maxChars`, external source link (`target="_blank" rel="noopener noreferrer"` with `ExternalLinkIcon`), and primary **`Use in voice`** button.
- `Load more` pagination button when `hasMore` is true.
- Clean loading, empty-search, and retryable error states.

- [ ] **Step 3: Create `client/src/components/VoiceHistoryList.tsx`**

Props:
```ts
interface Props {
  clips: VoiceClip[];
  activeClipId: string | null;
  onSelectClip: (id: string) => void;
  onRemoveClip: (id: string) => void;
}
```
Behaviour:
- Lists saved clips from `localStorage` with snippet, source label, character count, relative/short date (`en-GB`), play toggle (renders `<ReadAloudPlayer src={clip.audioUrl} />` for the active clip), and remove button (`TrashIcon`, `aria-label="Remove saved clip"`).
- Note indicating clips are stored in this browser's local storage only.

- [ ] **Step 4: Create `client/src/components/VoiceStudioModal.tsx`**

Behaviour:
- Subscribes to `getTtsStatus()` / `subscribeTtsStatus()`; when `!open`, returns `null` (so any mounted `<ReadAloudPlayer />` unmounts and stops audio cleanly).
- Accessibility: `role="dialog" aria-modal="true" aria-labelledby={titleId}`, Tab focus trap, body scroll lock, Escape and backdrop click close **only when not in `paying` or `synthesising`**, restores focus to `returnFocusRef` on close. Close `X` button disabled during `paying` / `synthesising`.
- Header: Satoshi mini avatar/title `"Satoshi Voice"` + concise subtitle `"Read your own text or verified Satoshi writings aloud"`, close button, and 3-tab bar (`Text`, `Satoshi Quotes`, and `Recent (N)` shown when `clips.length > 0`).
- **Tab 1 (`Text`)**:
  - Provenance strip when `loadedQuote` is active:
    - Unmodified (`rawText === loadedQuote.text`): `Verified Satoshi Nakamoto · ${loadedQuote.sourceLabel} · ${shortDate}` + external link + `Clear`.
    - Edited (`rawText !== loadedQuote.text`): `Edited excerpt from Satoshi Nakamoto · ${loadedQuote.sourceLabel}` + `Restore original` button + `Clear`.
  - `<textarea>` with placeholder `"Paste or type text to read aloud, or pick a verified Satoshi quote…"`, disabled while quoting/paying/synthesising.
  - Empty-state helper row offering quick **`Browse Satoshi quotes`** button switching to `Satoshi Quotes` tab.
  - Live metrics bar: sanitised character count (`N / 12,000`), over-limit warning (`Trim by X characters to synthesise`) if `sanitised.length > status.maxChars`, live estimated price (`formatSats` + `formatUsd`, noting 100-char minimum when `0 < chars < 100`) and estimated duration (`formatEstimatedLength`).
- **Inline `confirm` phase** (replaces tab content cleanly — zero nested modals):
  - Displays Purchase (`Text-to-speech transcription`), Source (`Custom text` or `Satoshi Nakamoto — <sourceLabel>`), Characters, Estimated length, exact Price (`formatSats` + `formatUsd`), BRC-100 payment & 0-conf refund note, expiry check (`quoteExpired` state with one-click **`Refresh price`** button), and buttons **`Back to edit`** / **`Confirm & pay`**.
- **In-flight phases (`quoting`, `paying`, `synthesising`)**:
  - Clear status readout (`Getting a price…`, `Check your wallet…`, `Synthesising audio…`) with locked dismissal notice during payment/synthesis.
- **`ready` phase**:
  - Displays `<ReadAloudPlayer src={readyAudio.audioUrl} />`, shows the spoken snippet/source label, auto-saves to `voiceHistory.ts`, and offers **`Synthesise another`** button.
- **Sticky footer**:
  - Always displays `TTS_VOICE_LABEL` + `TTS_VOICE_DISCLOSURE` notice (matching `ReadAloudPayModal.tsx`) alongside primary action button (`Get price & pay` in `compose`, `Confirm & pay` in `confirm`).
- **Errors**:
  - Displays friendly error banner (`describeTtsError(err)`), refund confirmation badge & `refundTxid` if present, preserving the user's text.

- [ ] **Step 5: Create `client/src/voiceStudio.css`**

Styles using existing CSS variables from `styles.css` (`--bg`, `--bg-raised`, `--border`, `--hover`, `--text`, `--text-muted`, `--accent`, `--shadow`, `--radius-pill`, `--cite-grad-from`) so light and dark themes stay completely cohesive:
- `.voice-nav-btn`: rounded pill (`height: 34px`, `padding: 0 12px 0 10px`, `border-radius: var(--radius-pill)`, `border: 1px solid var(--border)`, `background: var(--bg-raised)`, subtle `--accent` icon colour and border highlight on hover, `focus-visible` ring).
- `.voice-modal-overlay` / `.voice-modal`:
  - Desktop: `width: min(640px, calc(100vw - 32px))`, `max-height: min(86dvh, 780px)`, `display: flex; flex-direction: column`, `border-radius: 20px`, scrollable `.voice-modal-body`, sticky `.voice-modal-footer`.
  - Mobile (`@media (max-width: 600px)`): full-width bottom sheet (`align-items: flex-end; padding: 0`), `width: 100vw`, `max-height: 92dvh`, `border-radius: 18px 18px 0 0`, `padding-bottom: calc(14px + env(safe-area-inset-bottom))`, touch-friendly buttons (`min-height: 44px`).
- Clean styling for tabs, provenance banner, textarea, live metrics bar, quote search box, filter pills, quote result cards, and recent clip items, plus `prefers-reduced-motion` and `forced-colors` support.

- [ ] **Step 6: Verify TypeScript & Vite build**

Run: `npm --prefix client run typecheck`
Expected: 0 errors.

- [ ] **Step 7: Commit Task 5**

```powershell
git add client/src/components/icons.tsx client/src/components/VoiceQuoteBrowser.tsx client/src/components/VoiceHistoryList.tsx client/src/components/VoiceStudioModal.tsx client/src/voiceStudio.css; if ($LASTEXITCODE -eq 0) { git commit -m "Add Voice Studio modal, Satoshi quote browser, clip history, and responsive styles" }
```

---

### Task 6: Top-Right `Voice` Navigation Button Across All 4 Headers, Root Wiring & Legal Copy Update

**Files:**
- Create: `client/src/components/VoiceNavButton.tsx`
- Modify: `client/src/main.tsx`
- Modify: `client/src/App.tsx`
- Modify: `client/src/components/ChatView.tsx`
- Modify: `client/src/components/SatoshiActivityPage.tsx`
- Modify: `client/src/components/LegalPage.tsx`
- Modify: `client/src/legalRevision.ts` (generated via `node client/scripts/stampLegalDate.mjs`)
- Modify: `client/src/styles.css`

**Interfaces:**
- Consumes: `VoiceStudioModal` (`client/src/components/VoiceStudioModal.tsx`), `VoiceWaveIcon` (`client/src/components/icons.tsx`), `getTtsStatus` / `subscribeTtsStatus` (`client/src/lib/tts.ts`).
- Produces:
  - `export function VoiceNavButton(props: { onOpen: (trigger: HTMLButtonElement) => void }): JSX.Element | null`
  - Top-right `Voice` button rendered in Landing, Chat, Activity, and Legal headers, opening the single root-mounted `VoiceStudioModal`.

- [ ] **Step 1: Create `client/src/components/VoiceNavButton.tsx`**

```tsx
import { useEffect, useState } from 'react';
import { getTtsStatus, subscribeTtsStatus, type TtsStatus } from '../lib/tts';
import '../voiceStudio.css';
import { VoiceWaveIcon } from './icons';

interface Props {
  onOpen: (trigger: HTMLButtonElement) => void;
}

export function VoiceNavButton({ onOpen }: Props) {
  const [status, setStatus] = useState<TtsStatus | null>(null);

  useEffect(() => {
    let alive = true;
    void getTtsStatus().then((next) => {
      if (alive) setStatus(next);
    });
    const unsubscribe = subscribeTtsStatus((next) => {
      if (alive) setStatus(next);
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, []);

  if (!status?.enabled) return null;

  return (
    <button
      type="button"
      className="voice-nav-btn"
      onClick={(e) => onOpen(e.currentTarget)}
      aria-label="Open Satoshi Voice text-to-speech"
      title="Satoshi Voice — text-to-speech"
    >
      <VoiceWaveIcon size={15} className="voice-nav-btn-icon" />
      <span>Voice</span>
    </button>
  );
}
```

- [ ] **Step 2: Mount `VoiceStudioModal` once in `client/src/main.tsx` and wire `onOpenVoice` to all 4 headers**

- In `client/src/main.tsx`:
  - Hold `const [voiceOpen, setVoiceOpen] = useState(false);` and `const voiceTriggerRef = useRef<HTMLButtonElement | null>(null);`.
  - `const handleOpenVoice = (el: HTMLButtonElement) => { voiceTriggerRef.current = el; setVoiceOpen(true); };`.
  - Pass `onOpenVoice={handleOpenVoice}` to `App`, `SatoshiActivityPage`, and `LegalPage`.
  - Render `<VoiceStudioModal open={voiceOpen} onClose={() => setVoiceOpen(false)} returnFocusRef={voiceTriggerRef} />` beside the active route inside `Root()`.
- In `client/src/App.tsx`: accept `{ onOpenVoice?: (el: HTMLButtonElement) => void }`, render `<VoiceNavButton onOpen={onOpenVoice} />` inside `.landing-topbar-end` before `<ThemeToggle />`, and pass `onOpenVoice` to `<ChatView />`.
- In `client/src/components/ChatView.tsx`: accept `onOpenVoice?: (el: HTMLButtonElement) => void` and render `<VoiceNavButton onOpen={props.onOpenVoice} />` at the start of `.chat-header-actions`.
- In `client/src/components/SatoshiActivityPage.tsx` and `client/src/components/LegalPage.tsx`: accept `{ onOpenVoice?: (el: HTMLButtonElement) => void }` and render `<VoiceNavButton onOpen={onOpenVoice} />` inside `.activity-header-end` before `<ThemeToggle />`.

- [ ] **Step 3: Align flex layout of `.landing-topbar-end` / `.activity-header-end` and narrow-screen Chat header in `client/src/styles.css`**

Ensure `.landing-topbar-end` and `.activity-header-end` use `display: flex; align-items: center; gap: 6px;` (currently they only have `margin-left: auto;`), and add `@media (max-width: 420px)` tightening `.chat-header` padding (`10px 10px`), `.chat-header-actions` gap (`2px`), and `.voice-nav-btn` horizontal padding so all buttons fit cleanly on 320px–375px screens.

- [ ] **Step 4: Update Privacy Read-aloud copy in `client/src/components/LegalPage.tsx` and stamp `legalRevision.ts`**

Inside `{/* legal-copy:start */}...{/* legal-copy:end */}` in `client/src/components/LegalPage.tsx`, update the `Read-aloud` list item to:
> **Read-aloud.** If you buy read-aloud, the text you submit (an AI answer, a Satoshi Nakamoto quote, or text you enter) is sent to Resemble AI to generate the audio. Your BSV payment is a public blockchain transaction, and we use WhatsOnChain to broadcast and check payments and to look up exchange rates.

Then run:
`node client/scripts/stampLegalDate.mjs`
so `client/src/legalRevision.ts` updates its SHA-256 hash and date automatically.

- [ ] **Step 5: Run full test suite, typecheck, and production build**

Run:
```powershell
npm test; if ($LASTEXITCODE -eq 0) { npm run typecheck }; if ($LASTEXITCODE -eq 0) { npm run build }
```
Expected: ALL tests pass, 0 TypeScript errors, clean `server/dist` and `public/` builds.

- [ ] **Step 6: Commit Task 6**

```powershell
git add client/src/components/VoiceNavButton.tsx client/src/main.tsx client/src/App.tsx client/src/components/ChatView.tsx client/src/components/SatoshiActivityPage.tsx client/src/components/LegalPage.tsx client/src/legalRevision.ts client/src/styles.css; if ($LASTEXITCODE -eq 0) { git commit -m "Add top-right Voice nav button across all headers and wire Voice Studio modal" }
```

---

## Plan Self-Review Checklist
- Every requirement in `docs/superpowers/specs/2026-12-23-voice-studio-tts-design.md` maps to a task (Tasks 1–6).
- Zero placeholders or vague steps.
- Exact type & function signatures align across tasks (`sanitizeTtsText`, `validateSpeakText`, `SatoshiQuoteIndex`, `loadQuoteIndex`, `createQuotesRouter`, `estimateTtsSatoshis`, `fetchQuotes`, `loadVoiceHistory`/`saveVoiceClip`/`removeVoiceClip`, `VoiceStudioModal`, `VoiceNavButton`).
- Every task compiles and passes its tests independently with zero stub files.
