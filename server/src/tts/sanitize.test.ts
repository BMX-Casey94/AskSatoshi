import { describe, expect, it } from 'vitest';
import { SSML_TAG_PATTERN, sanitizeTtsText, validateSpeakText } from './sanitize.js';

describe('sanitizeTtsText', () => {
  it('normalises CRLF and lone CR line endings to LF', () => {
    expect(sanitizeTtsText('a\r\nb\rc')).toBe('a\nb\nc');
    expect(sanitizeTtsText('a\r\n\r\nb')).toBe('a\n\nb');
  });

  it('collapses three or more newlines to a single blank line', () => {
    expect(sanitizeTtsText('a\n\n\n\nb')).toBe('a\n\nb');
    expect(sanitizeTtsText('a\n\n\n\n\n\nb')).toBe('a\n\nb');
    expect(sanitizeTtsText('a\n\nb')).toBe('a\n\nb');
  });

  it('strips trailing spaces and tabs before newlines', () => {
    expect(sanitizeTtsText('a  \nb\t\nc')).toBe('a\nb\nc');
    expect(sanitizeTtsText('a \t \n\nb')).toBe('a\n\nb');
  });

  it('trims leading and trailing whitespace', () => {
    expect(sanitizeTtsText('  hi  ')).toBe('hi');
    expect(sanitizeTtsText('\n\n\thi\t\n\n')).toBe('hi');
  });

  it('keeps tabs and newlines inside the text', () => {
    expect(sanitizeTtsText('a\tb\nc')).toBe('a\tb\nc');
  });

  it('strips ASCII C0 and DEL control characters', () => {
    expect(sanitizeTtsText('a\u0000b\u0007c\u001bd')).toBe('abcd');
    expect(sanitizeTtsText('bell\u0007')).toBe('bell');
    expect(sanitizeTtsText('del\u007Fhere')).toBe('delhere');
    expect(sanitizeTtsText('esc\u001b[0mplain')).toBe('esc[0mplain');
  });

  it('strips zero-width and Unicode bidi override characters', () => {
    expect(sanitizeTtsText('a\u200Bb\u202Ec\uFEFFd')).toBe('abcd');
    expect(sanitizeTtsText('\u200Eleft\u200Fto\u200Dright')).toBe('lefttoright');
    expect(sanitizeTtsText('iso\u2066lated\u2069\u2067\u2068')).toBe('isolated');
  });

  it('strips SSML directive tags', () => {
    expect(sanitizeTtsText('<speak>Hello world</speak>')).toBe('Hello world');
    expect(sanitizeTtsText('Hello <break time="1s"/>world')).toBe('Hello world');
    expect(sanitizeTtsText('<audio src="https://example.com/a.mp3"/>')).toBe('');
    expect(sanitizeTtsText('<prosody rate="fast">Slow down</prosody>')).toBe('Slow down');
    expect(sanitizeTtsText('<p>One</p>\n<s>Two</s>')).toBe('One\nTwo');
    expect(sanitizeTtsText('<resemble language="english">Hi there</resemble>')).toBe('Hi there');
  });

  it('strips SSML tags case-insensitively', () => {
    expect(sanitizeTtsText('<SPEAK>Hi</SPEAK>')).toBe('Hi');
    expect(sanitizeTtsText('Hi<Break Time="1s"/>there')).toBe('Hithere');
  });

  it('preserves ordinary maths comparisons and prose', () => {
    expect(sanitizeTtsText('x < y and y > 0')).toBe('x < y and y > 0');
    expect(sanitizeTtsText('if x < 3 then y = 2')).toBe('if x < 3 then y = 2');
    expect(sanitizeTtsText('Satoshi wrote that 21 < 22 > 20.')).toBe('Satoshi wrote that 21 < 22 > 20.');
  });

  it('preserves angle-bracketed tokens that are not SSML tags', () => {
    expect(sanitizeTtsText('#include <stdio.h>')).toBe('#include <stdio.h>');
    expect(sanitizeTtsText('a < b')).toBe('a < b');
  });

  it('strips fragments that only become a whole tag after an earlier removal', () => {
    expect(sanitizeTtsText('<sp<speak>eak>hi')).toBe('hi');
  });

  it('returns an empty string for whitespace-only input', () => {
    expect(sanitizeTtsText('')).toBe('');
    expect(sanitizeTtsText('     ')).toBe('');
    expect(sanitizeTtsText('\n\n\t \r\n')).toBe('');
    expect(sanitizeTtsText('\u200B\u200B\uFEFF')).toBe('');
  });
});

describe('validateSpeakText', () => {
  it('accepts ordinary prose with tabs, newlines and maths comparisons', () => {
    expect(validateSpeakText('hello')).toEqual({ ok: true });
    expect(validateSpeakText('line one\nline two')).toEqual({ ok: true });
    expect(validateSpeakText('a\tb')).toEqual({ ok: true });
    expect(validateSpeakText('x < y and y > 0')).toEqual({ ok: true });
    expect(validateSpeakText('#include <stdio.h>')).toEqual({ ok: true });
  });

  it('accepts invisible zero-width characters so pasted answers still work', () => {
    expect(validateSpeakText('past\u200Bed answer')).toEqual({ ok: true });
  });

  it('rejects empty and whitespace-only text', () => {
    expect(validateSpeakText('')).toEqual({ ok: false, reason: 'empty' });
    expect(validateSpeakText('     ')).toEqual({ ok: false, reason: 'empty' });
    expect(validateSpeakText('\n\t\r\n ')).toEqual({ ok: false, reason: 'empty' });
  });

  it('rejects ASCII control characters', () => {
    expect(validateSpeakText('hi\u0000!')).toEqual({ ok: false, reason: 'control-chars' });
    expect(validateSpeakText('bell\u0007')).toEqual({ ok: false, reason: 'control-chars' });
    expect(validateSpeakText('\u001b[0mred')).toEqual({ ok: false, reason: 'control-chars' });
    expect(validateSpeakText('del\u007F')).toEqual({ ok: false, reason: 'control-chars' });
  });

  it('rejects raw SSML tags case-insensitively', () => {
    expect(validateSpeakText('<speak>hi</speak>')).toEqual({ ok: false, reason: 'ssml-tags' });
    expect(validateSpeakText('<SPEAK>hi</SPEAK>')).toEqual({ ok: false, reason: 'ssml-tags' });
    expect(validateSpeakText('hi<break time="1s"/>')).toEqual({ ok: false, reason: 'ssml-tags' });
    expect(validateSpeakText('<Prosody rate="fast">hi</Prosody>')).toEqual({ ok: false, reason: 'ssml-tags' });
  });

  it('does not treat maths comparisons as SSML tags', () => {
    expect(validateSpeakText('if x < 3 then')).toEqual({ ok: true });
  });
});

describe('SSML_TAG_PATTERN', () => {
  it('is a non-global pattern so repeated tests stay stateless', () => {
    expect(SSML_TAG_PATTERN.global).toBe(false);
    expect(SSML_TAG_PATTERN.ignoreCase).toBe(true);
    expect(SSML_TAG_PATTERN.test('<speak>')).toBe(true);
    expect(SSML_TAG_PATTERN.test('<speak>')).toBe(true);
  });
});

describe('sanitise then validate invariant', () => {
  const dirty = [
    '<speak>Hello <break time="1s"/>world</speak>',
    'hi\u0000there\u0007',
    '\u200Bzero\u202Ewidth\uFEFF',
    'a  \r\n\r\n\r\n\r\nb\t',
    '#include <stdio.h> and x < y',
    '<audio src="https://example.com/a.mp3"/>',
    '<prosody rate="fast">fast talk</prosody>',
  ];

  it('never yields output that validateSpeakText rejects', () => {
    for (const input of dirty) {
      const out = sanitizeTtsText(input);
      if (out.length === 0) continue;
      expect(validateSpeakText(out), `sanitised output for ${JSON.stringify(input)}`).toEqual({ ok: true });
    }
  });
});
