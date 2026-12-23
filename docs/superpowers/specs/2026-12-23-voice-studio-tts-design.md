# Standalone Voice Studio (TTS) & Verified Satoshi Quote Finder — Design Spec

**Date:** 23 December 2026  
**Status:** Draft for review  
**Scope:** Standalone paid text-to-speech pop-up modal, top-right navigation trigger, verified Satoshi Nakamoto quote search API (`/api/quotes`), corpus authenticity fixes, separate Bitcoin whitepaper pin, and `/api/tts` input hardening.

---

## 1. Goal & User Value

Clone and extend the existing paid "Read aloud" (Resemble AI + BSV BRC-100) feature from chat responses into a standalone, mobile-optimised Voice pop-up accessible from the top-right navigation bar on every page. Visitors can either:

1. Paste or type their own text to have it read aloud in the configured AI voice, or
2. Search and browse verified Satoshi Nakamoto writings — curated Nakamoto Institute quotes, cleaned Satoshi emails and forum posts, and the canonical 31 October 2008 Bitcoin whitepaper — load a passage into the editor (optionally trimming it to reduce cost), and have it read aloud.

Pricing, BRC-100 wallet payment verification, synthesis, MP3 download, automatic failure refunds, and AI voice disclosures work identically to the existing chat Read Aloud pipeline.

---

## 2. Corpus Authenticity & Whitepaper Data Pipeline

### 2.1 Fixing Non-Satoshi Contamination in `satoshi-corpus.json`

An audit of `server/data/satoshi-corpus.json` (906 documents) identified four ingestion defects where non-Satoshi words currently appear inside Satoshi records. All four will be fixed in the fetch scripts and the pinned corpus refreshed:

1. **BitcoinTalk forum reposts (`server/scripts/fetch-satoshi-corpus.mjs`)**:
   - Exclude forum posts where `title` starts with `Repost:` and the body dumps another user's post (specifically `post-bitcointalk-6` (`bitcoinbitcoin` + `sirius-m`), `post-bitcointalk-7` (`anonguy54`), `post-bitcointalk-10` (`bitcoinbitcoin`), and `post-bitcointalk-12` (`scott`)).
2. **Entity-encoded `>` reply quotes (`server/scripts/fetch-satoshi-corpus.mjs`)**:
   - Run `stripQuotedReplies()` and `htmlToText()` *before* stripping lines starting with `>`, so `&gt;` entities (currently surviving in `post-bitcointalk-11` and `email-p2p-research-36`, `37`, `38`) decode to `>` and are removed reliably.
3. **Mike Hearn Gmail HTML extraction (`server/scripts/privateEmails.mjs`)**:
   - Fix body extraction on `https://plan99.net/~mike/satoshi-emails/thread{1-5}.html` so each Satoshi-authored `<table class="message">` extracts Satoshi's own reply text rather than a nested Gmail quoted message (`<div class="im">` / preceding correspondent `<font>` block), and strips `[Quoted text hidden]` and `On … wrote:` quote tails.
4. **Martti Malmi forwarded third-party emails (`server/scripts/privateEmails.mjs`)**:
   - Truncate email bodies at forward delimiters (`-------- Original Message --------`, `-----Original Message-----`, `Begin forwarded message:`) *before* applying the 40-character minimum threshold, removing third-party emails (`email-private-malmi-202`, `204`, `221`, `223`, `232`, `238`).

### 2.2 Separate Bitcoin Whitepaper Pin (`server/data/satoshi-whitepaper.json`)

- Add `server/scripts/fetch-satoshi-whitepaper.mjs` (and an `npm run fetch-whitepaper` script in `server/package.json`, also runnable alongside `fetch-corpus`).
- Source: canonical 31 October 2008 Bitcoin whitepaper from the Nakamoto Institute repository (`NakamotoInstitute/nakamotoinstitute.org`).
- Pin format: `{ pin: { repo, commit, fetchedAt, sections: 13 }, documents: WhitepaperDoc[] }`.
- Split into 13 addressable prose records (`whitepaper-abstract`, `whitepaper-1` … `whitepaper-12`), covering the **Abstract** and **Sections 1–12** verbatim, omitting the References bibliography (which consists of other authors' paper citations).
- Each record stores:
  - `id`: e.g. `whitepaper-abstract`, `whitepaper-1`
  - `kind`: `'whitepaper'`
  - `title`: e.g. `Bitcoin Whitepaper — Abstract`, `Bitcoin Whitepaper — 1. Introduction`
  - `date`: `'2008-10-31T18:10:00Z'`
  - `url`: `'https://satoshi.nakamotoinstitute.org/bitcoin-whitepaper/'`
  - `text`: clean plain prose
- Storing the whitepaper in its own JSON file keeps `server/src/satoshiActivity.ts` timeline counts and chat BM25 rankings unaffected.

---

## 3. Backend Architecture

### 3.1 Verified Quote Search Module (`server/src/quotes/`)

Four focused files with clear boundaries:

1. **`server/src/quotes/authenticity.ts`**:
   - Pure, testable runtime sanitiser and guardrail applied to every document loaded into the quote index (defence-in-depth even if an older corpus pin is ever loaded):
     - Excludes denylisted non-Satoshi / mixed-author IDs: `post-bitcointalk-6`, `post-bitcointalk-7`, `post-bitcointalk-10`, `post-bitcointalk-12`, and `email-private-malmi-3` (30,214-character pasted FAQ containing third-party questions).
     - Excludes any record matching `/^Repost:/i` with multi-author delimiter headers.
     - Strips residual `>` quoted lines, forward dividers (`-------- Original Message --------` and tails), `[Quoted text hidden]`, and orphan attribution lines (`"<Name> wrote:"`, `"On ... wrote:"`, leading `"From: <other>"` lines).
     - Validates `url` starts with `https://` and belongs to an allow-listed archive host (`satoshi.nakamotoinstitute.org`, `mmalmi.github.io`, `plan99.net`, `github.com`); falls back to `https://satoshi.nakamotoinstitute.org/` if invalid.
     - Drops any document whose cleaned text is shorter than 25 characters.
   - Derives a clean `sourceLabel` from record `id` and `kind`:
     - `quote` → `Curated quote`
     - `whitepaper` → `Bitcoin Whitepaper`
     - `post-bitcointalk-*` → `BitcoinTalk`
     - `post-p2pfoundation-*` → `P2P Foundation`
     - `email-cryptography-*` → `Cryptography list`
     - `email-bitcoin-list-*` → `Bitcoin mailing list`
     - `email-p2p-research-*` → `P2P Research list`
     - `email-private-malmi-*` → `Email to Martti Malmi`
     - `email-private-hearn-*` → `Email to Mike Hearn`
     - `email-private-finney-*` → `Email to Hal Finney`
     - `email-private-weidai-*` → `Email to Wei Dai`
2. **`server/src/quotes/index.ts`**:
   - Loads `server/data/satoshi-corpus.json` and `server/data/satoshi-whitepaper.json` using literal `join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', '<file>')` paths so Vercel's `@vercel/nft` static file tracer bundles both files.
   - Filters and normalises all records through `authenticity.ts` and `sanitizeTtsText()` (so returned `chars` matches the exact TTS billing count).
   - Builds a `MiniSearch` BM25 index over `title` and `text` (title boost `3`, prefix search, fuzzy `0.1`).
   - Query execution (`search({ q, kind, limit, offset })`):
     - **Empty `q`**: returns browsable entries filtered by `kind`. For `all`, curated quotes appear first, followed by whitepaper sections in order (Abstract → 12), then forum posts and emails sorted newest-first. For `whitepaper`, returns sections in canonical order (Abstract → 12).
     - **Non-empty `q`**: combines MiniSearch BM25 hits with a deterministic exact-substring boost (case-insensitive) so searching an exact phrase from a famous quote ranks that quote first, plus a modest tie-break preference for `quote` and `whitepaper` entries when `kind === 'all'`.
     - Computes a context-centred `excerpt` (~220 characters around the first query match, or the leading ~220 characters when browsing).
3. **`server/src/quotes/routes.ts`**:
   - Express router mounted at `/api/quotes` in `server/src/index.ts`.
   - Dedicated IP rate limiter: `90 requests / 60 seconds` (`standardHeaders: 'draft-8'`, `legacyHeaders: false`), isolated from `/api/tts`'s `20 req/min` limiter.
   - `GET /api/quotes` query schema (Zod):
     - `q`: optional string, trimmed, max 200 characters (default `''`).
     - `kind`: `'all' | 'quote' | 'whitepaper' | 'post' | 'email'` (default `'all'`).
     - `limit`: integer `1..30` (default `15`).
     - `offset`: integer `0..1000` (default `0`).
   - Returns `400 { error: { code: 'QUOTES_BAD_INPUT', message } }` on validation failure.
   - Returns `200`:
     ```json
     {
       "total": 42,
       "hasMore": true,
       "items": [
         {
           "id": "quote-12",
           "kind": "quote",
           "sourceLabel": "Curated quote",
           "title": "Quoted remark",
           "date": "2010-07-29T20:00:56Z",
           "url": "https://satoshi.nakamotoinstitute.org/quotes/",
           "excerpt": "If you don't believe me or don't get it, I don't have time to try to convince you, sorry.",
           "text": "If you don't believe me or don't get it, I don't have time to try to convince you, sorry.",
           "chars": 89
         }
       ]
     }
     ```
   - Never logs search query strings.

### 3.2 TTS Input Hardening (`server/src/tts/`)

- Add `server/src/tts/sanitize.ts` using a single shared `SSML_TAG_RE` constant (`/<\/?(?:speak|break|audio|prosody|emphasis|say-as|sub|phoneme|voice|lang|s|p|mark|desc|lexicon|metadata|resemble)\b[^>]*>/gi`):
  - `sanitizeTtsText(raw: string): string`:
    - Converts `\r\n` and `\r` to `\n`.
    - Strips ASCII control characters (`[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]`) and zero-width / Unicode bidi override characters (`[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]`).
    - Strips XML/SSML tags matching `SSML_TAG_RE`.
    - Collapses 3+ consecutive blank lines to `\n\n` and trims leading/trailing whitespace.
  - `validateSpeakText(text: string): { ok: true } | { ok: false; reason: string }`:
    - Rejects strings that are empty after `.trim()` (fixes an existing bug where whitespace-only strings pass `min(1)` and match `quote.chars`, take payment, and then throw inside `chunkText()`).
    - Rejects raw ASCII control characters (`[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]`) and raw SSML tags matching the exact same `SSML_TAG_RE` pattern (tested non-globally).
- Update `POST /api/tts/speak` in `server/src/tts/routes.ts`:
  - Run `validateSpeakText(text)` *before* calling `deps.treasury.verifyPayment(...)`, returning `400 TTS_BAD_INPUT` so malformed or empty input fails fast without charging or triggering refund transactions.
- Update `client/src/components/ReadAloudButton.tsx` to pass `renderPlainText(text)` through `sanitizeTtsText()` as well, so chat Read Aloud and Voice Studio share identical text normalisation and can never trigger false `400 TTS_BAD_INPUT` rejections on technical prose.
- Pricing (`server/src/tts/pricing.ts`), quote TTL (10 min), single-use quote/txid enforcement, Resemble chunking, and automatic refunds remain completely unchanged.

---

## 4. Frontend Architecture & UX

### 4.1 Shared Client Helpers

1. **`client/src/lib/ttsText.ts`**:
   - `sanitizeTtsText(raw: string): string` — exact parity with `server/src/tts/sanitize.ts`.
   - `estimateTtsSatoshis(chars: number, bsvUsd: number): number` — exact parity with `server/src/tts/pricing.ts` (`COST_USD_PER_1000_CHARS = 0.04`, `PRICE_MULTIPLIER = 2.5`, `RATE_BUFFER = 0.9`, `MIN_BILLED_CHARS = 100`).
   - Shared display formatters (`formatSats`, `formatUsd`, `formatEstimatedLength`) reused by both `ReadAloudPayModal.tsx` and `VoiceStudioModal.tsx` so pricing presentation stays identical across chat Read Aloud and Voice Studio.
2. **`client/src/lib/quotes.ts`**:
   - Typed `fetchQuotes({ q, kind, limit, offset, signal })` client for `GET /api/quotes` with runtime response validation.
3. **`client/src/lib/voiceHistory.ts`**:
   - Client-only `localStorage` store (`ask-satoshi:voice-clips:v1`, capped at 20 most recent items) holding `{ id, purchaseId, audioUrl, snippet, sourceLabel, chars, durationSeconds, createdAt }`.
   - Strictly validates every loaded `audioUrl` against `/^\/api\/tts\/audio\/p_[A-Za-z0-9_-]+$/` and ignores malformed or unavailable `localStorage` entries without throwing.

### 4.2 Navigation Bar Trigger (`VoiceNavButton`)

- Add inline `VoiceWaveIcon` to `client/src/components/icons.tsx` (hand-rolled SVG matching the existing 24×24 stroke-2 icon set).
- Create `client/src/components/VoiceNavButton.tsx`:
  - Subscribes to `getTtsStatus()` / `subscribeTtsStatus()` (zero extra network calls). Returns `null` when `!status?.enabled`.
  - Renders a compact rounded pill button (`border-radius: 999px`) with `<VoiceWaveIcon size={15} />` and label **`Voice`**, styled with theme-aware surface/border tokens and subtle `--accent` (`#f7931a`) hover emphasis.
  - Accepts `onOpen: (triggerEl: HTMLButtonElement) => void`.
- Render `<VoiceNavButton />` at the start of the top-right action cluster in all four headers:
  - `client/src/App.tsx` (`.landing-topbar-end`)
  - `client/src/components/ChatView.tsx` (`.chat-header-actions`)
  - `client/src/components/SatoshiActivityPage.tsx` (`.activity-header-end`)
  - `client/src/components/LegalPage.tsx` (`.activity-header-end`)
- Tighten header spacing at `@media (max-width: 420px)` so all controls in `ChatView` remain on a single row cleanly.

### 4.3 Top-Level Modal Mount (`client/src/main.tsx`)

- Hold `voiceOpen` state and `voiceTriggerRef` once in `Root()` (`client/src/main.tsx`).
- Pass `onOpenVoice` to `App`, `SatoshiActivityPage`, and `LegalPage`.
- Render `<VoiceStudioModal open={voiceOpen} onClose={() => setVoiceOpen(false)} returnFocusRef={voiceTriggerRef} />` once at the root.

### 4.4 Voice Studio Pop-up (`VoiceStudioModal` + sub-components)

Break the modal cleanly into focused, testable units:
- `client/src/components/VoiceStudioModal.tsx`: Dialog shell, focus trap, Escape/backdrop handling (dismissal locked during `paying` and `synthesising`), body scroll lock, focus restoration, header/tabs (`Text`, `Satoshi Quotes`, `Recent`), and TTS phase state machine (`compose | quoting | confirm | paying | synthesising | ready`).
- `client/src/components/VoiceQuoteBrowser.tsx`: Search input (250ms debounce + `AbortController`), source filter pills (`All`, `Curated quotes`, `Whitepaper`, `Forum posts`, `Emails`), result cards with source badge/date/title/excerpt/char count/estimated satoshis/external source link/`Use in voice` button, pagination (`Load more`), empty state, and retryable error state.
- `client/src/components/VoiceHistoryList.tsx`: Displays saved paid clips from `voiceHistory.ts`, allowing in-modal replay via `<ReadAloudPlayer />`, MP3 download, and removal from the browser list.
- `client/src/voiceStudio.css`: Scoped styles for the rounded nav pill and modal layout:
  - **Desktop**: `width: min(640px, calc(100vw - 32px))`, `max-height: min(86vh, 780px)`, centred dialog with internal scroll body and sticky footer.
  - **Mobile (`<= 600px`)**: Full-width bottom sheet (`width: 100vw`, `max-height: 92dvh`, top corner radius `16px`, `env(safe-area-inset-bottom)` safe-area padding, minimum 44px touch targets).

#### Core UX Flows

1. **Custom text & quote trimming (`Text` tab)**:
   - When a quote is loaded from `Satoshi Quotes`, display a provenance strip (`Verified Satoshi Nakamoto · <sourceLabel> · <date>` + external link). If the user edits the textarea, switch the strip to `Edited excerpt from Satoshi Nakamoto` with a `Restore original` button.
   - Display sanitised character count (`N / 12,000`), live estimated satoshi price and approximate duration beneath the textarea. If text exceeds `maxChars`, highlight the overage count without silently truncating and disable submission until within limit.
   - Offer a quick `Browse Satoshi quotes` shortcut when the textarea is empty.
2. **Inline payment confirmation (`confirm` phase)**:
   - Clicking **`Get price & pay`** sanitises the text, freezes an immutable `lockedText` snapshot, calls `POST /api/tts/quote` once, and renders the confirmation view inline inside the modal (no nested modal-on-modal).
   - Displays Purchase (`Text-to-speech transcription`), Characters, Estimated length, exact satoshis + approximate fiat, refund guarantee note, and the mandatory `TTS_VOICE_LABEL` + `TTS_VOICE_DISCLOSURE` notice.
   - If the 10-minute quote expires before confirmation, surfaces an expiry notice with a one-click **`Refresh price`** action.
3. **Payment, synthesis & playback (`paying` → `synthesising` → `ready`)**:
   - Reuses `payAndSpeak(lockedText, quote, onProgress)` from `client/src/lib/tts.ts` (note: extend `submitSpeak` / `payAndSpeak` return value to also include `purchaseId` and `durationSeconds` already returned by `POST /api/tts/speak`, without breaking existing `ReadAloudButton` callers).
   - Locks modal dismissal during `paying` and `synthesising`.
   - On success, saves the clip to `voiceHistory.ts`, displays `<ReadAloudPlayer src={audioUrl} />` (play/pause, seek scrub, MP3 download, AI voice label), and provides a `Synthesise another` button.
   - Closing the modal unmounts `<ReadAloudPlayer />`, stopping audio playback cleanly.

### 4.5 Legal & Privacy Copy (`client/src/components/LegalPage.tsx`)

- Update the **Read-aloud** bullet under Privacy to state accurately: *"If you buy read-aloud, the text you submit (an AI answer, a Satoshi Nakamoto quote, or text you enter) is sent to Resemble AI to generate the audio."*
- Bump `LEGAL_UPDATED_LABEL` in `client/src/legalRevision.ts` to reflect the updated notice date.

---

## 5. Security & Error Handling Summary

| Risk / Failure Mode | Control |
|---|---|
| Non-Satoshi text returned as a Satoshi quote | Fixed in ingest scripts + enforced at runtime by `server/src/quotes/authenticity.ts` denylist & quote/forward strippers |
| SSML / XML / control-char injection into Resemble AI | Stripped deterministically on client (`sanitizeTtsText`) and rejected server-side (`400 TTS_BAD_INPUT`) *before* payment verification |
| Whitespace-only input causing post-payment synth failure / refund loop | Rejected server-side (`400 TTS_BAD_INPUT`) before payment verification |
| Quote-vs-speak length desync | Immutable `lockedText` snapshot frozen at quote request; server enforces `text.length === quote.chars` |
| Search typing exhausting `/api/tts` 20 req/min limit | `/api/quotes` mounted with independent `90 req/min` limiter |
| ReDoS / oversized search query | Zod cap `q` ≤ 200 chars, MiniSearch lexical lookup (no user regex) |
| XSS / poisoned `localStorage` audio URLs | Plain React text rendering, `https://` archive host allow-list, strict `/^\/api\/tts\/audio\/p_[A-Za-z0-9_-]+$/` validation on stored clips |
| Unintended dismissal during BRC-100 payment | Backdrop click, Escape, and close button disabled during `paying` and `synthesising` |
| Privacy / log leakage | Server never logs user TTS text or quote search queries |
| CSP compatibility | All new APIs and audio are same-origin `'self'`; no CSP relaxation required |

---

## 6. Verification & Testing Plan

1. **Server tests (Vitest)**:
   - `server/src/quotes/authenticity.test.ts`: Unit tests for every contamination pattern (BitcoinTalk `Repost:`, Hearn mis-parsed replies, `>` lines, Malmi forwarded mail, mixed Q&A, unsafe URLs) plus an integration assertion scanning the real pinned `satoshi-corpus.json` and `satoshi-whitepaper.json`.
   - `server/src/quotes/index.test.ts`: Search ranking (exact phrase boost, title boost), `kind` filters, canonical whitepaper section ordering, empty-query browsing, pagination, and excerpt generation.
   - `server/src/quotes/routes.test.ts`: HTTP `200`/`400` responses, Zod validation boundaries, and dedicated rate limiter behaviour.
   - `server/src/tts/sanitize.test.ts` & additions to `server/src/tts/routes.test.ts`: Whitespace-only, control-char, and SSML tag rejections before payment verification; safe preservation of ordinary punctuation and math (`a < b`).
   - Regression pass over all existing `server/src/**/*.test.ts` suites.
2. **Client tests (Vitest)**:
   - `client/src/lib/ttsText.test.ts`: Parity tests confirming `estimateTtsSatoshis` matches server `quoteSatoshis` across boundary character counts (`1`, `50`, `99`, `100`, `101`, `1000`, `12000`) and verifying `sanitizeTtsText` matches server sanitisation.
   - `client/src/lib/voiceHistory.test.ts`: Storage round-trip, 20-clip eviction cap, malformed JSON resilience, and strict `audioUrl` allow-list filtering.
   - Regression pass over `client/src/lib/ttsVoice.test.ts`, `ttsErrors.test.ts`, and `ttsPlayer.test.ts`.
3. **Build & visual verification**:
   - Full `npm test` and `npm run build` across both `server` and `client`.
   - Desktop and mobile browser inspection (light and dark themes) checking the top-right `Voice` pill on all pages and the modal tabs, quote search, pricing display, and responsive bottom-sheet behaviour.
