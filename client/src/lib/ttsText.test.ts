/**
 * Parity tests for the client-side TTS text and pricing helpers. The client must agree
 * with the server on what a character is and what a character costs, so these tests
 * import the server modules directly and compare results rather than hard-coding a copy
 * of the arithmetic that could drift from it.
 */

import { describe, expect, it } from 'vitest';
import {
  MIN_BILLED_CHARS,
  estimateTtsSatoshis,
  formatEstimatedLength,
  formatSats,
  formatUsd,
  sanitizeTtsText,
} from './ttsText';
import { MIN_BILLED_CHARS as SERVER_MIN_BILLED_CHARS, quoteSatoshis } from '../../../server/src/tts/pricing.js';
import { sanitizeTtsText as serverSanitizeTtsText } from '../../../server/src/tts/sanitize.js';

describe('billing constants', () => {
  it('uses the same minimum billed length as the server', () => {
    expect(MIN_BILLED_CHARS).toBe(100);
    expect(MIN_BILLED_CHARS).toBe(SERVER_MIN_BILLED_CHARS);
  });
});

describe('estimateTtsSatoshis', () => {
  const CHAR_COUNTS = [1, 50, 99, 100, 101, 137, 1000, 2400, 5000, 12000, 48000];
  const RATES = [1.5, 7, 15, 20, 47.5, 100, 333.33];

  it('matches the server quote bit-for-bit across the boundary grid', () => {
    for (const chars of CHAR_COUNTS) {
      for (const bsvUsd of RATES) {
        expect(
          estimateTtsSatoshis(chars, bsvUsd),
          `chars=${chars} bsvUsd=${bsvUsd}`,
        ).toBe(quoteSatoshis(chars, bsvUsd));
      }
    }
  });

  it('matches the server on a wide sweep of realistic lengths', () => {
    for (let chars = 1; chars <= 2000; chars += 7) {
      expect(estimateTtsSatoshis(chars, 15)).toBe(quoteSatoshis(chars, 15));
      expect(estimateTtsSatoshis(chars, 47.5)).toBe(quoteSatoshis(chars, 47.5));
    }
  });

  it('prices known values exactly', () => {
    expect(estimateTtsSatoshis(1000, 15)).toBe(740_741);
    expect(estimateTtsSatoshis(100, 47.5)).toBe(23_392);
    expect(estimateTtsSatoshis(2400, 15)).toBe(1_777_778);
  });

  it('bills at least the minimum length', () => {
    expect(estimateTtsSatoshis(1, 15)).toBe(estimateTtsSatoshis(MIN_BILLED_CHARS, 15));
    expect(estimateTtsSatoshis(99, 15)).toBe(estimateTtsSatoshis(MIN_BILLED_CHARS, 15));
    expect(estimateTtsSatoshis(101, 15)).toBeGreaterThan(estimateTtsSatoshis(100, 15));
  });

  it('returns zero for lengths or rates it cannot price', () => {
    expect(estimateTtsSatoshis(0, 15)).toBe(0);
    expect(estimateTtsSatoshis(-10, 15)).toBe(0);
    expect(estimateTtsSatoshis(Number.NaN, 15)).toBe(0);
    expect(estimateTtsSatoshis(Number.POSITIVE_INFINITY, 15)).toBe(0);
    expect(estimateTtsSatoshis(1000, 0)).toBe(0);
    expect(estimateTtsSatoshis(1000, -1)).toBe(0);
    expect(estimateTtsSatoshis(1000, Number.NaN)).toBe(0);
    expect(estimateTtsSatoshis(1000, Number.POSITIVE_INFINITY)).toBe(0);
  });
});

describe('sanitizeTtsText parity with the server', () => {
  const SAMPLES = [
    '',
    '   ',
    '\n\n\t \r\n',
    'plain prose',
    '  padded  ',
    'a\r\nb\rc',
    'a\n\n\n\nb',
    'a  \nb\t\nc',
    'a\tb\nc',
    'a\u0000b\u0007c\u001bd',
    'bell\u0007',
    'del\u007Fhere',
    'esc\u001b[0mplain',
    'a\u200Bb\u202Ec\uFEFFd',
    '\u200Eleft\u200Fto\u200Dright',
    'iso\u2066lated\u2069\u2067\u2068',
    '\u200B\u200B\uFEFF',
    '<speak>Hello world</speak>',
    'Hello <break time="1s"/>world',
    '<audio src="https://example.com/a.mp3"/>',
    '<prosody rate="fast">Slow down</prosody>',
    '<p>One</p>\n<s>Two</s>',
    '<resemble language="english">Hi there</resemble>',
    '<SPEAK>Hi</SPEAK>',
    'Hi<Break Time="1s"/>there',
    'x < y and y > 0',
    'if x < 3 then y = 2',
    '#include <stdio.h>',
    'a < b',
    '<sp<speak>eak>hi',
    '<sp<sp<sp<speak>eak>eak>eak>deep',
    'Satoshi wrote that 21 < 22 > 20.',
    'Mixed\r\n\r\n\r\n<speak>tags</speak> and\u200B invisibles  \n',
  ];

  it('produces the same string as the server for every sample', () => {
    for (const sample of SAMPLES) {
      expect(sanitizeTtsText(sample), JSON.stringify(sample)).toBe(serverSanitizeTtsText(sample));
    }
  });

  it('counts characters identically to the server after sanitising', () => {
    for (const sample of SAMPLES) {
      expect(sanitizeTtsText(sample).length).toBe(serverSanitizeTtsText(sample).length);
    }
  });

  it('prices the sanitised length identically to the server', () => {
    for (const sample of SAMPLES) {
      const chars = sanitizeTtsText(sample).length;
      // The server rejects a quote for zero characters outright (`chars` is `.min(1)`),
      // so the empty outputs have no server price to match; the client shows 0 instead.
      if (chars === 0) continue;
      expect(estimateTtsSatoshis(chars, 15), JSON.stringify(sample)).toBe(quoteSatoshis(chars, 15));
    }
  });
});

describe('sanitizeTtsText behaviour', () => {
  it('normalises line endings and collapses blank-line runs', () => {
    expect(sanitizeTtsText('a\r\nb\rc')).toBe('a\nb\nc');
    expect(sanitizeTtsText('a\n\n\n\nb')).toBe('a\n\nb');
  });

  it('strips control, zero-width and SSML debris but keeps prose', () => {
    expect(sanitizeTtsText('hi\u0000there')).toBe('hithere');
    expect(sanitizeTtsText('zero\u200Bwidth')).toBe('zerowidth');
    expect(sanitizeTtsText('<speak>Hello</speak>')).toBe('Hello');
    expect(sanitizeTtsText('x < y and y > 0')).toBe('x < y and y > 0');
    expect(sanitizeTtsText('#include <stdio.h>')).toBe('#include <stdio.h>');
  });

  it('returns an empty string for whitespace-only input', () => {
    expect(sanitizeTtsText('   ')).toBe('');
    expect(sanitizeTtsText('\u200B\uFEFF')).toBe('');
  });
});

describe('formatSats', () => {
  it('groups digits in UK English', () => {
    expect(formatSats(740_741)).toBe('740,741');
    expect(formatSats(1_234_567)).toBe('1,234,567');
    expect(formatSats(0)).toBe('0');
    expect(formatSats(100)).toBe('100');
  });
});

describe('formatUsd', () => {
  it('shows two decimals for a penny or more', () => {
    expect(formatUsd(740_741, 15)).toBe('\u2248 $0.11');
    expect(formatUsd(100_000_000, 47.5)).toBe('\u2248 $47.50');
  });

  it('shows three decimals below a penny so the figure is not a bare zero', () => {
    expect(formatUsd(100, 15)).toBe('\u2248 $0.000');
    expect(formatUsd(20_000, 15)).toBe('\u2248 $0.003');
    expect(formatUsd(66_667, 15)).toBe('\u2248 $0.01');
  });

  it('returns an empty string when there is nothing sensible to show', () => {
    expect(formatUsd(0, 15)).toBe('');
    expect(formatUsd(-5, 15)).toBe('');
    expect(formatUsd(Number.NaN, 15)).toBe('');
    expect(formatUsd(1000, 0)).toBe('');
    expect(formatUsd(1000, Number.NaN)).toBe('');
    expect(formatUsd(1000, Number.POSITIVE_INFINITY)).toBe('');
  });
});

describe('formatEstimatedLength', () => {
  it('reports seconds below a minute', () => {
    expect(formatEstimatedLength(100, 60)).toBe('~6s');
    expect(formatEstimatedLength(500, 60)).toBe('~30s');
  });

  it('never reports a zero-second reading', () => {
    expect(formatEstimatedLength(0, 60)).toBe('~1s');
    expect(formatEstimatedLength(1, 0)).toBe('~1s');
  });

  it('reports whole minutes with the remaining seconds', () => {
    expect(formatEstimatedLength(1000, 60)).toBe('~1m 0s');
    expect(formatEstimatedLength(2400, 60)).toBe('~2m 24s');
    expect(formatEstimatedLength(3600, 60)).toBe('~3m 36s');
  });

  it('falls back to one second rather than rendering a NaN figure', () => {
    expect(formatEstimatedLength(Number.NaN, 60)).toBe('~1s');
    expect(formatEstimatedLength(1000, Number.NaN)).toBe('~1s');
    expect(formatEstimatedLength(1000, Number.POSITIVE_INFINITY)).toBe('~1s');
  });
});
