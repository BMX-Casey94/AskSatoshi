/**
 * Client-side mirror of the server's TTS text hygiene and pricing.
 *
 * The character count shown before payment must be the count the server will bill, and
 * the estimate shown before payment must be the number the server will quote. Any drift
 * between the two implementations would show a visitor one price and charge another, so
 * the rules here are copied verbatim from `server/src/tts/sanitize.ts` and
 * `server/src/tts/pricing.ts` rather than approximated. `ttsText.test.ts` asserts parity
 * against the server modules directly, so a change to one side fails the build.
 *
 * If you change a rule here, change it there in the same commit.
 */

/** Upper bound on nested-tag strip passes; realistic text converges in one or two. */
const MAX_TAG_STRIP_PASSES = 8;

const SSML_TAG_NAMES =
  'speak|break|audio|prosody|emphasis|say-as|sub|phoneme|voice|lang|s|p|mark|desc|lexicon|metadata|resemble';

/**
 * Matches a whole SSML/XML tag, opening or closing. The `(?=[\s/>])` guard after the
 * element name keeps ordinary prose intact: `<stdio.h>` and `x < y` fail the lookahead
 * because the next character is neither whitespace, `/` nor `>`.
 */
const SSML_TAG_PATTERN_GLOBAL = new RegExp(`<\\/?(?:${SSML_TAG_NAMES})(?=[\\s/>])[^>]*>`, 'gi');

/** C0 controls and DEL, keeping TAB (0x09) and LF (0x0A). */
const CONTROL_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

/** Zero-width and bidi override characters: invisible, but they corrupt speech and counting. */
const INVISIBLE_CHARS = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

export const COST_USD_PER_1000_CHARS = 0.04;
export const PRICE_MULTIPLIER = 2.5;
export const RATE_BUFFER = 0.9;
export const MIN_BILLED_CHARS = 100;

/**
 * The user-facing rate, computed as one constant. The server derives it the same way, and
 * folding it into a single value first is what keeps the two floating-point results
 * identical: `0.04 * 2.5` is exactly `0.1`, whereas dividing by 1000 before multiplying
 * would round differently.
 */
const PRICE_USD_PER_1000_CHARS = COST_USD_PER_1000_CHARS * PRICE_MULTIPLIER;

/**
 * Normalise text for speech and for counting. Removes invisible debris (zero-width and
 * bidi characters) that copy-pasted answers carry, strips SSML so Resemble does not read
 * markup aloud, and collapses whitespace noise. Mirrors the server rule for rule.
 */
export function sanitizeTtsText(raw: string): string {
  let text = raw
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL_CHARS, '')
    .replace(INVISIBLE_CHARS, '');

  // Removing one tag can splice its neighbours into a new tag (`<sp<speak>eak>hi`).
  // Repeat until stable; every pass that matches removes at least one character, so this
  // terminates, and the bound stops crafted input from costing CPU.
  for (let pass = 0; pass < MAX_TAG_STRIP_PASSES; pass++) {
    const next = text.replace(SSML_TAG_PATTERN_GLOBAL, '');
    if (next === text) break;
    text = next;
  }

  return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Satoshis the server will charge for `chars` characters at the given BSV/USD spot.
 * Returns `0` rather than `NaN` when the inputs cannot be priced, so a caller can render
 * a figure without guarding every call site.
 *
 * The count is truncated to a whole character: the server validates `chars` as an
 * integer, so this is a defensive no-op for a real request, and it keeps a fractional
 * length from producing a price the server would never quote.
 */
export function estimateTtsSatoshis(chars: number, bsvUsd: number): number {
  if (!Number.isFinite(chars) || chars <= 0 || !Number.isFinite(bsvUsd) || bsvUsd <= 0) return 0;
  const billed = Math.max(Math.trunc(chars), MIN_BILLED_CHARS);
  return Math.ceil(((billed * (PRICE_USD_PER_1000_CHARS / 1000)) / (bsvUsd * RATE_BUFFER)) * 1e8);
}

/** Group digits in UK English: 740741 becomes `740,741`. */
export function formatSats(satoshis: number): string {
  return satoshis.toLocaleString('en-GB');
}

/**
 * Approximate dollar value of a satoshi amount. Returns `''` when there is nothing
 * sensible to show, so the caller can omit the element rather than print `$0.00`.
 * Below a penny, three decimals are shown because two would round the figure to zero.
 */
export function formatUsd(satoshis: number, bsvUsd: number): string {
  const usd = (satoshis / 100_000_000) * bsvUsd;
  if (!Number.isFinite(usd) || usd <= 0) return '';
  const digits = usd < 0.01 ? 3 : 2;
  return `≈ $${usd.toFixed(digits)}`;
}

/** Estimated playing time, never shorter than a second: `~6s`, `~1m 0s`, `~2m 24s`. */
export function formatEstimatedLength(chars: number, secondsPerThousand: number): string {
  // `status.estimatedSecondsPerThousandChars` is validated as finite when the status is
  // parsed, so this guard only covers a caller passing something else; without it the
  // arithmetic would render `~NaNm NaNs` into the payment dialog.
  if (!Number.isFinite(chars) || !Number.isFinite(secondsPerThousand)) return '~1s';
  const raw = (chars / 1000) * secondsPerThousand;
  const seconds = Math.max(1, Math.round(raw));
  if (seconds < 60) return `~${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0 ? `~${minutes}m 0s` : `~${minutes}m ${rest}s`;
}
