/**
 * Tests for the browser-local paid-clip history. The store holds a URL the player will
 * fetch and an id the UI will key on, so every read is treated as untrusted input:
 * a tampered entry must be dropped rather than rendered.
 */

import { describe, expect, it, vi } from 'vitest';
import {
  SAFE_AUDIO_URL_RE,
  VOICE_HISTORY_KEY,
  VOICE_HISTORY_MAX,
  loadVoiceHistory,
  removeVoiceClip,
  saveVoiceClip,
  type VoiceClip,
} from './voiceHistory';

interface StubStorage extends Pick<Storage, 'getItem' | 'setItem'> {
  readonly data: Map<string, string>;
  readonly writes: number;
}

function stubStorage(initial?: Record<string, string>): StubStorage {
  const data = new Map<string, string>(Object.entries(initial ?? {}));
  const state = { writes: 0 };
  return {
    data,
    get writes() {
      return state.writes;
    },
    getItem(key: string): string | null {
      return data.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      state.writes += 1;
      data.set(key, value);
    },
  };
}

function clipInput(overrides: Partial<Omit<VoiceClip, 'id' | 'createdAt'>> = {}) {
  return {
    purchaseId: 'p_abc123',
    audioUrl: '/api/tts/audio/p_abc123',
    snippet: 'Bitcoin is a peer-to-peer electronic cash system.',
    sourceLabel: 'Pasted text',
    chars: 120,
    ...overrides,
  };
}

function storedJson(storage: StubStorage): unknown {
  const raw = storage.data.get(VOICE_HISTORY_KEY);
  return raw === undefined ? undefined : JSON.parse(raw);
}

describe('constants', () => {
  it('uses a versioned key and a 20-clip cap', () => {
    expect(VOICE_HISTORY_KEY).toBe('ask-satoshi:voice-clips:v1');
    expect(VOICE_HISTORY_MAX).toBe(20);
  });

  it('accepts only same-origin paid audio paths', () => {
    expect(SAFE_AUDIO_URL_RE.test('/api/tts/audio/p_abc123')).toBe(true);
    expect(SAFE_AUDIO_URL_RE.test('/api/tts/audio/p_a-b_C9')).toBe(true);
    expect(SAFE_AUDIO_URL_RE.test('javascript:alert(1)')).toBe(false);
    expect(SAFE_AUDIO_URL_RE.test('https://evil.example/a.mp3')).toBe(false);
    expect(SAFE_AUDIO_URL_RE.test('/api/tts/audio/../../secret')).toBe(false);
    expect(SAFE_AUDIO_URL_RE.test('/api/tts/audio/p_abc123?x=1')).toBe(false);
    expect(SAFE_AUDIO_URL_RE.test('/api/tts/audio/abc123')).toBe(false);
  });
});

describe('loadVoiceHistory', () => {
  it('returns an empty list when nothing has been stored', () => {
    expect(loadVoiceHistory(stubStorage())).toEqual([]);
  });

  it('round-trips a saved clip', () => {
    const storage = stubStorage();
    saveVoiceClip({ ...clipInput(), createdAt: 1_700_000_000_000 }, storage);
    const loaded = loadVoiceHistory(storage);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toEqual({
      id: 'p_abc123',
      purchaseId: 'p_abc123',
      audioUrl: '/api/tts/audio/p_abc123',
      snippet: 'Bitcoin is a peer-to-peer electronic cash system.',
      sourceLabel: 'Pasted text',
      chars: 120,
      createdAt: 1_700_000_000_000,
    });
  });

  it('keeps an optional duration when it is a finite non-negative number', () => {
    const storage = stubStorage();
    saveVoiceClip({ ...clipInput(), durationSeconds: 42.5 }, storage);
    expect(loadVoiceHistory(storage)[0]?.durationSeconds).toBe(42.5);
  });

  it('drops a duration that is not a usable number but keeps the clip', () => {
    const storage = stubStorage({
      [VOICE_HISTORY_KEY]: JSON.stringify([
        { ...clipInput(), id: 'p_one', purchaseId: 'p_one', audioUrl: '/api/tts/audio/p_one', durationSeconds: 'long', createdAt: 5 },
        { ...clipInput(), id: 'p_two', purchaseId: 'p_two', audioUrl: '/api/tts/audio/p_two', durationSeconds: -3, createdAt: 4 },
      ]),
    });
    const loaded = loadVoiceHistory(storage);
    expect(loaded.map((clip) => clip.id)).toEqual(['p_one', 'p_two']);
    expect(loaded.every((clip) => clip.durationSeconds === undefined)).toBe(true);
  });

  it('drops an unusable duration on save but still keeps the paid clip', () => {
    const storage = stubStorage();
    const list = saveVoiceClip({ ...clipInput(), durationSeconds: Number.NaN }, storage);
    expect(list).toHaveLength(1);
    expect(list[0]?.durationSeconds).toBeUndefined();
    expect(loadVoiceHistory(storage)[0]?.durationSeconds).toBeUndefined();
  });

  it('keeps only the newest entry for a duplicated purchase id', () => {
    const storage = stubStorage({
      [VOICE_HISTORY_KEY]: JSON.stringify([
        { ...clipInput(), id: 'p_dup', purchaseId: 'p_dup', audioUrl: '/api/tts/audio/p_dup', snippet: 'old', createdAt: 10 },
        { ...clipInput(), id: 'p_dup', purchaseId: 'p_dup', audioUrl: '/api/tts/audio/p_dup', snippet: 'new', createdAt: 20 },
      ]),
    });
    const loaded = loadVoiceHistory(storage);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.snippet).toBe('new');
  });

  it('returns an empty list for malformed or unexpected JSON', () => {
    expect(loadVoiceHistory(stubStorage({ [VOICE_HISTORY_KEY]: 'not json{' }))).toEqual([]);
    expect(loadVoiceHistory(stubStorage({ [VOICE_HISTORY_KEY]: '{"clips":[]}' }))).toEqual([]);
    expect(loadVoiceHistory(stubStorage({ [VOICE_HISTORY_KEY]: 'null' }))).toEqual([]);
    expect(loadVoiceHistory(stubStorage({ [VOICE_HISTORY_KEY]: '42' }))).toEqual([]);
  });

  it('survives a storage that throws on read', () => {
    const storage = {
      getItem(): string | null {
        throw new Error('SecurityError');
      },
    };
    expect(loadVoiceHistory(storage)).toEqual([]);
  });

  it('survives a missing window when no storage is passed', () => {
    expect(loadVoiceHistory()).toEqual([]);
  });

  it('drops entries whose audio address is not a paid same-origin clip', () => {
    const unsafe = [
      'javascript:alert(1)',
      'https://evil.example/a.mp3',
      '/api/tts/audio/../../secret',
      '//evil.example/api/tts/audio/p_abc123',
      '/api/tts/audio/p_abc123?download=1',
      'data:audio/mp3;base64,AAAA',
      '/api/tts/audio/',
      '',
    ];
    const rows = unsafe.map((audioUrl, index) => ({
      ...clipInput(),
      id: `p_ok${index}`,
      purchaseId: `p_ok${index}`,
      audioUrl,
      createdAt: 1_000 + index,
    }));
    const storage = stubStorage({ [VOICE_HISTORY_KEY]: JSON.stringify(rows) });
    expect(loadVoiceHistory(storage)).toEqual([]);
  });

  it('drops entries with an invalid purchase id', () => {
    const rows = [
      { ...clipInput(), id: 'not-a-purchase', purchaseId: 'not-a-purchase', createdAt: 1 },
      { ...clipInput(), id: 'p_abc123', purchaseId: 'p_abc123?x', createdAt: 2 },
      { ...clipInput(), id: '', purchaseId: '', createdAt: 3 },
    ];
    const storage = stubStorage({ [VOICE_HISTORY_KEY]: JSON.stringify(rows) });
    expect(loadVoiceHistory(storage)).toEqual([]);
  });

  it('drops entries missing required fields', () => {
    const rows: unknown[] = [
      null,
      'string',
      42,
      {},
      { ...clipInput(), id: 'p_abc123', createdAt: 1, chars: undefined },
      { ...clipInput(), id: 'p_abc123', createdAt: 1, chars: '120' },
      { ...clipInput(), id: 'p_abc123', createdAt: 1, chars: -1 },
      { ...clipInput(), id: 'p_abc123', createdAt: 1, chars: 1.5 },
      { ...clipInput(), id: 'p_abc123', createdAt: 1, snippet: 5 },
      { ...clipInput(), id: 'p_abc123', createdAt: 1, snippet: '' },
      { ...clipInput(), id: 'p_abc123', createdAt: 1, sourceLabel: '' },
      { ...clipInput(), id: 'p_abc123', createdAt: 1, sourceLabel: '   ' },
      { ...clipInput(), id: 'p_abc123', createdAt: 1, sourceLabel: 'x'.repeat(61) },
      { ...clipInput(), id: 'p_abc123', createdAt: '1' },
      { ...clipInput(), id: 'p_abc123', createdAt: Number.NaN },
      { ...clipInput(), id: 'p_abc123', createdAt: 1, purchaseId: 7 },
    ];
    const storage = stubStorage({ [VOICE_HISTORY_KEY]: JSON.stringify(rows) });
    expect(loadVoiceHistory(storage)).toEqual([]);
  });

  it('bounds a tampered snippet and label on read', () => {
    const storage = stubStorage({
      [VOICE_HISTORY_KEY]: JSON.stringify([
        {
          ...clipInput(),
          id: 'p_abc123',
          snippet: `  ${'y'.repeat(500)}  `,
          sourceLabel: '  Pasted text  ',
          createdAt: 1,
        },
      ]),
    });
    const [clip] = loadVoiceHistory(storage);
    expect(clip?.snippet.length).toBe(140);
    expect(clip?.snippet.endsWith('\u2026')).toBe(true);
    expect(clip?.sourceLabel).toBe('Pasted text');
  });

  it('keeps the valid entries alongside the rejected ones', () => {
    const rows = [
      { ...clipInput(), id: 'p_good', purchaseId: 'p_good', audioUrl: '/api/tts/audio/p_good', createdAt: 10 },
      { ...clipInput(), id: 'p_bad', purchaseId: 'p_bad', audioUrl: 'javascript:alert(1)', createdAt: 20 },
    ];
    const storage = stubStorage({ [VOICE_HISTORY_KEY]: JSON.stringify(rows) });
    expect(loadVoiceHistory(storage).map((clip) => clip.id)).toEqual(['p_good']);
  });

  it('sorts newest-first and caps the list', () => {
    const rows = Array.from({ length: VOICE_HISTORY_MAX + 5 }, (_unused, index) => ({
      ...clipInput(),
      id: `p_${index}`,
      purchaseId: `p_${index}`,
      audioUrl: `/api/tts/audio/p_${index}`,
      createdAt: index,
    }));
    const storage = stubStorage({ [VOICE_HISTORY_KEY]: JSON.stringify(rows) });
    const loaded = loadVoiceHistory(storage);
    expect(loaded).toHaveLength(VOICE_HISTORY_MAX);
    expect(loaded[0]?.createdAt).toBe(VOICE_HISTORY_MAX + 4);
    expect(loaded[loaded.length - 1]?.createdAt).toBe(5);
  });
});

describe('saveVoiceClip', () => {
  it('prepends a new clip and returns the updated list', () => {
    const storage = stubStorage();
    saveVoiceClip({ ...clipInput(), createdAt: 100 }, storage);
    const list = saveVoiceClip(
      { ...clipInput(), purchaseId: 'p_second', audioUrl: '/api/tts/audio/p_second', createdAt: 200 },
      storage,
    );
    expect(list.map((clip) => clip.id)).toEqual(['p_second', 'p_abc123']);
    expect(loadVoiceHistory(storage).map((clip) => clip.id)).toEqual(['p_second', 'p_abc123']);
  });

  it('defaults createdAt to now', () => {
    const storage = stubStorage();
    const before = Date.now();
    const [clip] = saveVoiceClip(clipInput(), storage);
    expect(clip?.createdAt).toBeGreaterThanOrEqual(before);
    expect(clip?.createdAt).toBeLessThanOrEqual(Date.now());
  });

  it('normalises the snippet and caps it at 140 characters', () => {
    const storage = stubStorage();
    const [collapsed] = saveVoiceClip({ ...clipInput(), snippet: '  a\n\n  b\t c  ' }, storage);
    expect(collapsed?.snippet).toBe('a b c');

    const long = 'word '.repeat(60).trim();
    const [truncated] = saveVoiceClip(
      { ...clipInput(), purchaseId: 'p_long', audioUrl: '/api/tts/audio/p_long', snippet: long },
      storage,
    );
    expect(truncated?.snippet.length).toBe(140);
    expect(truncated?.snippet.endsWith('\u2026')).toBe(true);
    expect(long.startsWith(truncated!.snippet.slice(0, -1))).toBe(true);
  });

  it('keeps a snippet of exactly 140 characters untouched', () => {
    const storage = stubStorage();
    const exact = 'x'.repeat(140);
    const [clip] = saveVoiceClip({ ...clipInput(), snippet: exact }, storage);
    expect(clip?.snippet).toBe(exact);
  });

  it('replaces an existing clip with the same purchase id and promotes it', () => {
    const storage = stubStorage();
    saveVoiceClip({ ...clipInput(), createdAt: 100 }, storage);
    saveVoiceClip(
      { ...clipInput(), purchaseId: 'p_other', audioUrl: '/api/tts/audio/p_other', createdAt: 200 },
      storage,
    );
    const list = saveVoiceClip({ ...clipInput(), snippet: 'Updated text', createdAt: 300 }, storage);
    expect(list).toHaveLength(2);
    expect(list[0]?.id).toBe('p_abc123');
    expect(list[0]?.snippet).toBe('Updated text');
    expect(list[0]?.createdAt).toBe(300);
    expect(loadVoiceHistory(storage)).toEqual(list);
  });

  it('evicts the oldest clip beyond the cap', () => {
    const storage = stubStorage();
    for (let index = 0; index < VOICE_HISTORY_MAX + 3; index += 1) {
      saveVoiceClip(
        {
          ...clipInput(),
          purchaseId: `p_${index}`,
          audioUrl: `/api/tts/audio/p_${index}`,
          createdAt: 1_000 + index,
        },
        storage,
      );
    }
    const list = loadVoiceHistory(storage);
    expect(list).toHaveLength(VOICE_HISTORY_MAX);
    expect(list[0]?.id).toBe(`p_${VOICE_HISTORY_MAX + 2}`);
    expect(list.some((clip) => clip.id === 'p_0')).toBe(false);
  });

  it('rejects an unsafe audio address and leaves storage untouched', () => {
    const storage = stubStorage();
    saveVoiceClip({ ...clipInput(), createdAt: 100 }, storage);
    const before = storage.data.get(VOICE_HISTORY_KEY);
    const writesBefore = storage.writes;

    const rejected = [
      'javascript:alert(1)',
      'https://evil.example/a.mp3',
      '/api/tts/audio/../../secret',
      '//evil.example/api/tts/audio/p_abc123',
      '/api/tts/audio/p_abc123?x=1',
      '',
    ];
    for (const audioUrl of rejected) {
      const list = saveVoiceClip({ ...clipInput(), audioUrl }, storage);
      expect(list.map((clip) => clip.id)).toEqual(['p_abc123']);
    }
    expect(storage.data.get(VOICE_HISTORY_KEY)).toBe(before);
    expect(storage.writes).toBe(writesBefore);
  });

  it('rejects an invalid purchase id and leaves storage untouched', () => {
    const storage = stubStorage();
    const writesBefore = storage.writes;
    const rejected = ['', 'abc123', 'p_abc 123', 'p_abc/def', '../p_abc', 'p_'];
    for (const purchaseId of rejected) {
      expect(saveVoiceClip({ ...clipInput(), purchaseId }, storage)).toEqual([]);
    }
    expect(storage.writes).toBe(writesBefore);
    expect(storage.data.has(VOICE_HISTORY_KEY)).toBe(false);
  });

  it('rejects a clip whose numeric fields are not usable', () => {
    const storage = stubStorage();
    expect(saveVoiceClip({ ...clipInput(), chars: Number.NaN }, storage)).toEqual([]);
    expect(saveVoiceClip({ ...clipInput(), chars: -1 }, storage)).toEqual([]);
    expect(saveVoiceClip({ ...clipInput(), chars: 1.5 }, storage)).toEqual([]);
    expect(saveVoiceClip({ ...clipInput(), createdAt: Number.NaN }, storage)).toEqual([]);
    expect(storage.writes).toBe(0);
  });

  it('rejects a clip whose purchase id disagrees with its audio address', () => {
    const storage = stubStorage();
    expect(
      saveVoiceClip({ ...clipInput(), purchaseId: 'p_other', audioUrl: '/api/tts/audio/p_abc123' }, storage),
    ).toEqual([]);
    expect(storage.writes).toBe(0);
  });

  it('rejects a clip with an empty or oversized source label', () => {
    const storage = stubStorage();
    expect(saveVoiceClip({ ...clipInput(), sourceLabel: '   ' }, storage)).toEqual([]);
    expect(saveVoiceClip({ ...clipInput(), sourceLabel: 'x'.repeat(61) }, storage)).toEqual([]);
    expect(storage.writes).toBe(0);
  });

  it('trims the source label before storing it', () => {
    const storage = stubStorage();
    const [clip] = saveVoiceClip({ ...clipInput(), sourceLabel: '  BitcoinTalk  ' }, storage);
    expect(clip?.sourceLabel).toBe('BitcoinTalk');
  });

  it('ignores a storage that throws on write but still returns the new list', () => {
    const storage = {
      getItem(): string | null {
        return null;
      },
      setItem(): void {
        throw new Error('QuotaExceededError');
      },
    };
    const list = saveVoiceClip({ ...clipInput(), createdAt: 100 }, storage);
    expect(list.map((clip) => clip.id)).toEqual(['p_abc123']);
  });

  it('works without any storage available', () => {
    const list = saveVoiceClip({ ...clipInput(), createdAt: 100 });
    expect(list.map((clip) => clip.id)).toEqual(['p_abc123']);
  });

  it('stores a plain JSON array under the versioned key', () => {
    const storage = stubStorage();
    saveVoiceClip({ ...clipInput(), createdAt: 100 }, storage);
    const parsed = storedJson(storage);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(1);
  });
});

describe('removeVoiceClip', () => {
  it('removes the matching clip and persists the change', () => {
    const storage = stubStorage();
    saveVoiceClip({ ...clipInput(), createdAt: 100 }, storage);
    saveVoiceClip(
      { ...clipInput(), purchaseId: 'p_second', audioUrl: '/api/tts/audio/p_second', createdAt: 200 },
      storage,
    );
    const list = removeVoiceClip('p_abc123', storage);
    expect(list.map((clip) => clip.id)).toEqual(['p_second']);
    expect(loadVoiceHistory(storage).map((clip) => clip.id)).toEqual(['p_second']);
  });

  it('is a no-op for an unknown id', () => {
    const storage = stubStorage();
    saveVoiceClip({ ...clipInput(), createdAt: 100 }, storage);
    expect(removeVoiceClip('p_missing', storage).map((clip) => clip.id)).toEqual(['p_abc123']);
    expect(loadVoiceHistory(storage)).toHaveLength(1);
  });

  it('survives a storage that throws on write', () => {
    const storage = {
      getItem(): string | null {
        return null;
      },
      setItem(): void {
        throw new Error('QuotaExceededError');
      },
    };
    expect(removeVoiceClip('p_abc123', storage)).toEqual([]);
  });
});

describe('tamper resistance', () => {
  it('drops an entry whose purchase id disagrees with its audio address', () => {
    const storage = stubStorage({
      [VOICE_HISTORY_KEY]: JSON.stringify([
        {
          id: 'p_one',
          purchaseId: 'p_two',
          audioUrl: '/api/tts/audio/p_one',
          snippet: 'text',
          sourceLabel: 'Pasted text',
          chars: 4,
          createdAt: 1,
        },
      ]),
    });
    // The three identities are written together, so a disagreement is corruption or
    // tampering, and the row cannot be trusted to play the clip it claims to name.
    expect(loadVoiceHistory(storage)).toEqual([]);
  });
});

describe('storage errors do not escape', () => {
  it('never throws when reading a corrupt store repeatedly', () => {
    const storage = stubStorage({ [VOICE_HISTORY_KEY]: '[{"id":' });
    expect(() => loadVoiceHistory(storage)).not.toThrow();
    expect(vi.fn(() => loadVoiceHistory(storage))()).toEqual([]);
  });
});
