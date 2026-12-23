/**
 * Browser-local list of paid voice clips. It exists so a visitor can replay audio they
 * have already paid for without paying twice, and it is deliberately the only record of
 * that purchase in the browser.
 *
 * Everything read back out of `localStorage` is treated as untrusted. The list holds a
 * URL that the player fetches and an id that the UI keys on, so a hand-edited or
 * corrupted entry must be dropped rather than rendered: a `javascript:` or off-site
 * address would otherwise reach an `<audio>` element or a download link. The audio URL
 * and the purchase id are written together and must agree — an entry where they disagree
 * is dropped, not repaired.
 *
 * Text fields are length-bounded on both read and write, because a tampered store could
 * otherwise put an arbitrarily large string into a one-line list row.
 */

export const VOICE_HISTORY_KEY = 'ask-satoshi:voice-clips:v1';

/** How many clips are kept. Older clips are evicted; the audio files remain on the server. */
export const VOICE_HISTORY_MAX = 20;

/** Only a paid, same-origin clip path is ever fetched, linked or stored. */
export const SAFE_AUDIO_URL_RE = /^\/api\/tts\/audio\/p_[A-Za-z0-9_-]+$/;

/** The purchase id embedded in a safe audio URL, which is also the entry's identity. */
const PURCHASE_ID_RE = /^p_[A-Za-z0-9_-]+$/;

const AUDIO_URL_PREFIX = '/api/tts/audio/';

const MAX_SNIPPET_CHARS = 140;

/** A source label is a badge caption, not prose: anything longer is corruption. */
const MAX_SOURCE_LABEL_CHARS = 60;

const ELLIPSIS = '…';

export interface VoiceClip {
  id: string;
  purchaseId: string;
  audioUrl: string;
  snippet: string;
  sourceLabel: string;
  chars: number;
  durationSeconds?: number;
  createdAt: number;
}

type ReadStorage = Pick<Storage, 'getItem'>;
type WriteStorage = Pick<Storage, 'getItem' | 'setItem'>;

/**
 * `window.localStorage` can throw on access alone (Safari private mode, disabled
 * storage), so the lookup itself is guarded rather than only the calls on it.
 */
function defaultStorage(): Storage | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

/** The purchase id a safe audio URL points at, or `null` if the URL is not one of ours. */
function purchaseIdFromUrl(audioUrl: string): string | null {
  if (!SAFE_AUDIO_URL_RE.test(audioUrl)) return null;
  const segment = audioUrl.slice(AUDIO_URL_PREFIX.length);
  return PURCHASE_ID_RE.test(segment) ? segment : null;
}

/**
 * A clip is only usable when its three identities agree: the audio URL is one of ours,
 * the purchase id is a well-formed id, and the two name the same purchase. They are
 * written together, so a disagreement means the row was hand-edited or corrupted, and
 * the row is dropped rather than repaired.
 */
function resolveClipIdentity(
  audioUrl: unknown,
  purchaseId: unknown,
): { audioUrl: string; purchaseId: string } | null {
  if (typeof audioUrl !== 'string' || typeof purchaseId !== 'string') return null;
  if (!PURCHASE_ID_RE.test(purchaseId)) return null;
  if (purchaseIdFromUrl(audioUrl) !== purchaseId) return null;
  return { audioUrl, purchaseId };
}

/** One line, single-spaced, at most {@link MAX_SNIPPET_CHARS} characters. */
function normaliseSnippet(raw: string): string {
  const flat = raw.replace(/\s+/g, ' ').trim();
  if (flat.length <= MAX_SNIPPET_CHARS) return flat;
  return `${flat.slice(0, MAX_SNIPPET_CHARS - 1)}${ELLIPSIS}`;
}

/** The trimmed label, or `null` when it is empty or too long to be genuine. */
function normaliseSourceLabel(raw: string): string | null {
  const label = raw.trim();
  if (label.length === 0 || label.length > MAX_SOURCE_LABEL_CHARS) return null;
  return label;
}

function asDuration(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Revive one stored row. Returns `null` for anything that is not a complete, safe clip:
 * a partially written entry is not worth keeping, and a silent repair of a required
 * field would mean the UI showing a clip it cannot play.
 */
function parseClip(value: unknown): VoiceClip | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;

  const identity = resolveClipIdentity(row.audioUrl, row.purchaseId);
  if (!identity) return null;

  const { snippet, sourceLabel, chars, createdAt } = row;
  if (typeof snippet !== 'string' || snippet.length === 0) return null;
  if (typeof sourceLabel !== 'string') return null;
  const label = normaliseSourceLabel(sourceLabel);
  if (!label) return null;
  if (typeof chars !== 'number' || !Number.isInteger(chars) || chars < 0) return null;
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) return null;

  const clip: VoiceClip = {
    id: identity.purchaseId,
    purchaseId: identity.purchaseId,
    audioUrl: identity.audioUrl,
    snippet: normaliseSnippet(snippet),
    sourceLabel: label,
    chars,
    createdAt,
  };
  const durationSeconds = asDuration(row.durationSeconds);
  if (durationSeconds !== undefined) clip.durationSeconds = durationSeconds;
  return clip;
}

/**
 * Newest first, then one entry per purchase. Deduplication runs after sorting so the
 * surviving entry is always the most recent copy of that purchase.
 */
function normaliseList(clips: VoiceClip[]): VoiceClip[] {
  const sorted = [...clips].sort((a, b) => b.createdAt - a.createdAt);
  const seen = new Set<string>();
  const kept: VoiceClip[] = [];
  for (const clip of sorted) {
    if (seen.has(clip.purchaseId)) continue;
    seen.add(clip.purchaseId);
    kept.push(clip);
    if (kept.length === VOICE_HISTORY_MAX) break;
  }
  return kept;
}

function write(storage: WriteStorage | undefined, clips: VoiceClip[]): void {
  if (!storage) return;
  try {
    storage.setItem(VOICE_HISTORY_KEY, JSON.stringify(clips));
  } catch {
    // Quota exceeded or storage disabled: the list still works for this session.
  }
}

/** Saved clips, newest first, with unsafe, incomplete and duplicate entries dropped. */
export function loadVoiceHistory(storage?: ReadStorage): VoiceClip[] {
  const target = storage ?? defaultStorage();
  if (!target) return [];

  let raw: string | null;
  try {
    raw = target.getItem(VOICE_HISTORY_KEY);
  } catch {
    return [];
  }
  if (!raw) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const clips: VoiceClip[] = [];
  for (const row of parsed) {
    const clip = parseClip(row);
    if (clip) clips.push(clip);
  }
  return normaliseList(clips);
}

/**
 * Record a paid clip and return the updated list. A clip whose audio address or purchase
 * id cannot be trusted is refused silently — the caller has just been paid for and given
 * a valid URL, so a rejected save means a bug or tampering, and storing it anyway would
 * put an unplayable row in the list.
 */
export function saveVoiceClip(
  input: Omit<VoiceClip, 'id' | 'createdAt'> & { createdAt?: number },
  storage?: WriteStorage,
): VoiceClip[] {
  const existing = loadVoiceHistory(storage);

  const identity = resolveClipIdentity(input.audioUrl, input.purchaseId);
  if (!identity) return existing;
  if (!Number.isInteger(input.chars) || input.chars < 0) return existing;
  if (typeof input.snippet !== 'string') return existing;
  if (typeof input.sourceLabel !== 'string') return existing;
  const label = normaliseSourceLabel(input.sourceLabel);
  if (!label) return existing;

  const createdAt = input.createdAt ?? Date.now();
  if (!Number.isFinite(createdAt)) return existing;

  const clip: VoiceClip = {
    id: identity.purchaseId,
    purchaseId: identity.purchaseId,
    audioUrl: identity.audioUrl,
    snippet: normaliseSnippet(input.snippet),
    sourceLabel: label,
    chars: input.chars,
    createdAt,
  };
  const durationSeconds = asDuration(input.durationSeconds);
  if (durationSeconds !== undefined) clip.durationSeconds = durationSeconds;

  const next = normaliseList([clip, ...existing]);
  write(storage ?? defaultStorage(), next);
  return next;
}

/** Forget one clip and return the updated list. Removing an unknown id changes nothing. */
export function removeVoiceClip(id: string, storage?: WriteStorage): VoiceClip[] {
  const existing = loadVoiceHistory(storage);
  const next = existing.filter((clip) => clip.id !== id);
  if (next.length !== existing.length) write(storage ?? defaultStorage(), next);
  return next;
}
