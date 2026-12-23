/**
 * Text hygiene for spoken output. Shared by `/api/tts/speak` validation and by the
 * quote index character counting, and mirrored on the client so both sides agree
 * on what a character is.
 *
 * Two distinct jobs, deliberately kept apart:
 * - `validateSpeakText` is a rejection gate. It runs before payment verification,
 *   so it must be cheap, stateless and decisive.
 * - `sanitizeTtsText` is a normaliser. It removes invisible debris (zero-width and
 *   bidi characters) that copy-pasted web answers carry, rather than rejecting it.
 */

const SSML_TAG_NAMES =
  'speak|break|audio|prosody|emphasis|say-as|sub|phoneme|voice|lang|s|p|mark|desc|lexicon|metadata|resemble';

/**
 * Matches a whole SSML/XML tag, opening or closing. The `(?=[\s/>])` guard after the
 * element name is what keeps ordinary prose intact: `<stdio.h>` and `x < y` fail the
 * lookahead because the next character is neither whitespace, `/` nor `>`.
 *
 * The `/?` before the element name is required so closing tags are stripped too;
 * without it a payload like `<prosody>hi</prosody>` leaves `</prosody>` in the spoken
 * text, which Resemble reads aloud as markup.
 *
 * Deliberately non-global: `RegExp.prototype.test` on a global pattern advances
 * `lastIndex`, which would make validation results depend on call order.
 */
export const SSML_TAG_PATTERN = new RegExp(`<\\/?(?:${SSML_TAG_NAMES})(?=[\\s/>])[^>]*>`, 'i');

/** Same source, global, for stripping every occurrence in one pass. */
const SSML_TAG_PATTERN_GLOBAL = new RegExp(SSML_TAG_PATTERN.source, 'gi');

/** Upper bound on nested-tag strip passes; realistic text converges in one or two. */
const MAX_TAG_STRIP_PASSES = 8;

/** C0 controls and DEL, keeping TAB (0x09) and LF (0x0A). */
const CONTROL_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

/** Non-global twin, so `.test` in `validateSpeakText` carries no `lastIndex` state. */
const CONTROL_CHARS_TEST = new RegExp(CONTROL_CHARS.source);

/** Zero-width and bidi override characters: invisible, but they corrupt speech and counting. */
const INVISIBLE_CHARS = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

export function sanitizeTtsText(raw: string): string {
  let text = raw
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL_CHARS, '')
    .replace(INVISIBLE_CHARS, '');

  // Removing one tag can splice its neighbours into a new tag (`<sp<speak>eak>hi`).
  // Repeat until stable; every pass that matches removes at least one character, so
  // this terminates, and the bound stops crafted input from costing CPU.
  for (let pass = 0; pass < MAX_TAG_STRIP_PASSES; pass++) {
    const next = text.replace(SSML_TAG_PATTERN_GLOBAL, '');
    if (next === text) break;
    text = next;
  }

  return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

export type SpeakTextValidation = { ok: true } | { ok: false; reason: 'empty' | 'control-chars' | 'ssml-tags' };

/**
 * Rejects text that cannot be spoken safely. Invisible zero-width and bidi characters
 * are intentionally allowed here: real clients paste them, and `sanitizeTtsText`
 * removes them on normalise.
 */
export function validateSpeakText(text: string): SpeakTextValidation {
  if (text.trim().length === 0) return { ok: false, reason: 'empty' };
  if (CONTROL_CHARS_TEST.test(text)) return { ok: false, reason: 'control-chars' };
  if (SSML_TAG_PATTERN.test(text)) return { ok: false, reason: 'ssml-tags' };
  return { ok: true };
}
