import { describe, expect, it } from 'vitest';
import {
  buildQueryUnderstandingRequest,
  expandTerms,
  headNounQuery,
  isPurelyPhatic,
  parseQueryUnderstanding,
  phraseExpansionQueries,
  rewriteCacheKey,
  RewriteCache,
  shouldSkipRewrite,
} from './queryUnderstanding.js';

describe('expandTerms', () => {
  it('expands known ecosystem acronyms, keeping the acronym alongside', () => {
    expect(expandTerms('NAR/DAR')).toBe('NAR/DAR Network Access Rules Digital Asset Recovery');
    expect(expandTerms('What is DAR?')).toBe('What is DAR? Digital Asset Recovery');
  });

  it('matches whole words only — darwin must not expand DAR', () => {
    expect(expandTerms('darwin award')).toBe('darwin award');
  });

  it('is idempotent when the expansion is already present', () => {
    expect(expandTerms('DAR Digital Asset Recovery')).toBe('DAR Digital Asset Recovery');
  });
});

describe('phraseExpansionQueries', () => {
  it('issues 1MB and leave/left as separate queries, and leaves NAR on the append path', () => {
    expect(phraseExpansionQueries('What is the 1MB limit?')).toEqual(['block size limit']);
    expect(phraseExpansionQueries('Was the 1 MB cap deliberate?')).toEqual(['block size limit']);
    expect(phraseExpansionQueries('Why did you leave Bitcoin?')).toEqual(['withdrew']);
    expect(phraseExpansionQueries('Why did you left the project?')).toEqual(['withdrew']);
    expect(phraseExpansionQueries('Why did you leave after you withdrew?')).toEqual([]);
    expect(phraseExpansionQueries('What did you mean by nodes can leave and rejoin?')).toEqual([]);
    expect(phraseExpansionQueries('The signature is on the left.')).toEqual([]);
    expect(phraseExpansionQueries('Why did you leave the block size alone?')).toEqual([]);
    expect(phraseExpansionQueries('you left')).toEqual(['withdrew']);
    expect(phraseExpansionQueries('why did he leave')).toEqual(['withdrew']);
    expect(phraseExpansionQueries('Satoshi left Bitcoin in 2011')).toEqual(['withdrew']);
    expect(expandTerms('NAR/DAR')).toBe('NAR/DAR Network Access Rules Digital Asset Recovery');
    expect(phraseExpansionQueries('What is NAR?')).toEqual([]);
    expect(phraseExpansionQueries('darwin award')).toEqual([]);
    expect(phraseExpansionQueries('Did someone co-opt Bitcoin?')).toEqual(['hijacked']);
    expect(phraseExpansionQueries('Was it coopted?')).toEqual(['hijacked']);
  });
});

describe('headNounQuery', () => {
  it('adds a short subject query only when the keyword query is longer', () => {
    expect(headNounQuery('How does a Merkle branch prove inclusion?')).toBe('merkle');
    expect(headNounQuery('What is a coinbase transaction?')).toBe('coinbase');
    expect(headNounQuery('Was the block size always meant to stay small?')).toBe('block size');
    expect(headNounQuery('How is double-spending prevented?')).toBe('double spend');
    expect(headNounQuery('Why was Bitcoin hijacked?')).toBeUndefined();
    expect(headNounQuery('block size')).toBeUndefined();
    expect(headNounQuery('merkle')).toBeUndefined();
  });
});

describe('shouldSkipRewrite', () => {
  it('skips standalone protocol-identifier questions that already retrieve perfectly', () => {
    expect(shouldSkipRewrite('What is BRC-100?')).toBe(true);
    expect(shouldSkipRewrite('How does OP_CHECKSIG work?')).toBe(true);
  });

  it('does not skip identifier questions that reference prior context', () => {
    expect(shouldSkipRewrite('And how does BRC-100 handle that?')).toBe(false);
  });

  it('skips bare courtesy messages', () => {
    expect(shouldSkipRewrite('thanks satoshi!')).toBe(true);
    expect(shouldSkipRewrite('hello')).toBe(true);
  });

  it('does not skip a courtesy opener that continues into a real question', () => {
    expect(shouldSkipRewrite('Thanks, Satoshi. Why did you leave Bitcoin?')).toBe(false);
  });

  it('does not skip conceptual or comparative questions', () => {
    expect(shouldSkipRewrite('Why did you leave Bitcoin and move onto other things?')).toBe(false);
    expect(shouldSkipRewrite('Is that comparable to NAR/DAR? Please help me compare the two.')).toBe(false);
  });
});

describe('buildQueryUnderstandingRequest', () => {
  const history = [
    { role: 'user' as const, content: 'What was the purpose for the alert key?' },
    { role: 'assistant' as const, content: 'I designed the alert system in 2010 as a practical mechanism…' },
  ];

  it('asks for a strict JSON contract with query, variants and followup', () => {
    const req = buildQueryUnderstandingRequest('Is that comparable to NAR/DAR?', history);
    expect(req.system).toContain('"query"');
    expect(req.system).toContain('"variants"');
    expect(req.system).toContain('"followup"');
    expect(req.system).toMatch(/ONLY a JSON object/);
    expect(req.system).toMatch(/never answer the question/i);
  });

  it('instructs acronym expansion and document-vocabulary variants', () => {
    const req = buildQueryUnderstandingRequest('Is that comparable to NAR/DAR?', history);
    expect(req.system).toContain('Network Access Rules');
    expect(req.system).toContain('Digital Asset Recovery');
    expect(req.system).toMatch(/vocabulary a source document/i);
  });

  it('carries the conversation and the latest message in the user content', () => {
    const req = buildQueryUnderstandingRequest('Is that comparable to NAR/DAR?', history);
    expect(req.userContent).toContain('User: What was the purpose for the alert key?');
    expect(req.userContent).toContain('Satoshi: I designed the alert system in 2010');
    expect(req.userContent).toContain('Is that comparable to NAR/DAR?');
  });

  it('keeps only the last few history messages and truncates long ones', () => {
    const long = 'x'.repeat(1_000);
    const many = [
      { role: 'user' as const, content: 'first — should be dropped' },
      { role: 'assistant' as const, content: 'second — should be dropped' },
      { role: 'user' as const, content: 'third' },
      { role: 'assistant' as const, content: long },
      { role: 'user' as const, content: 'fifth' },
      { role: 'assistant' as const, content: 'sixth' },
    ];
    const req = buildQueryUnderstandingRequest('why?', many);
    expect(req.userContent).not.toContain('should be dropped');
    expect(req.userContent).toContain('User: third');
    expect(req.userContent).not.toContain(long);
  });
});

describe('parseQueryUnderstanding', () => {
  it('parses a bare JSON reply', () => {
    const u = parseQueryUnderstanding(
      '{"query": "why Satoshi left Bitcoin departure", "variants": ["withdrew from public view disillusioned"], "followup": false}',
      'Why did you leave Bitcoin?',
    );
    expect(u).toEqual({
      query: 'why Satoshi left Bitcoin departure',
      variants: ['withdrew from public view disillusioned'],
      followUp: false,
      needsRetrieval: true,
    });
  });

  it('parses a fenced JSON reply', () => {
    const u = parseQueryUnderstanding(
      '```json\n{"query": "why Satoshi left Bitcoin", "variants": [], "followup": false}\n```',
      'Why did you leave Bitcoin?',
    );
    expect(u?.query).toBe('why Satoshi left Bitcoin');
  });

  it('returns undefined for prose so the caller fails open', () => {
    expect(parseQueryUnderstanding('Here is your query: Satoshi departure', 'Why did you leave?')).toBeUndefined();
    expect(parseQueryUnderstanding('', 'Why did you leave?')).toBeUndefined();
    expect(parseQueryUnderstanding('{not json}', 'Why did you leave?')).toBeUndefined();
  });

  it('returns undefined when the query is missing or empty', () => {
    expect(parseQueryUnderstanding('{"variants": [], "followup": false}', 'Why did you leave?')).toBeUndefined();
    expect(parseQueryUnderstanding('{"query": "  ", "variants": []}', 'Why did you leave?')).toBeUndefined();
  });

  it('collapses whitespace and newlines in the query', () => {
    const u = parseQueryUnderstanding(
      '{"query": "alert   key\nsystem comparison", "variants": []}',
      'alert key?',
    );
    expect(u?.query).toBe('alert key system comparison');
  });

  it('caps variants at three, dedupes them and drops empties and repeats of the query', () => {
    const u = parseQueryUnderstanding(
      '{"query": "alert key purpose", "variants": ["alert key purpose", "alert system emergency", "", "alert key safe mode", "alert key retirement", "a fifth variant"], "followup": false}',
      'alert key?',
    );
    expect(u?.variants).toEqual(['alert system emergency', 'alert key safe mode', 'alert key retirement']);
  });

  it('parses the followup flag, defaulting to false', () => {
    expect(
      parseQueryUnderstanding('{"query": "alert key compared with DAR", "variants": [], "followup": true}', 'compare them?', 'alert key?')?.followUp,
    ).toBe(true);
    expect(
      parseQueryUnderstanding('{"query": "alert key purpose", "variants": []}', 'alert key?')?.followUp,
    ).toBe(false);
  });

  it('rejects a rewrite that shares no vocabulary with the question or context (hallucination guard)', () => {
    expect(
      parseQueryUnderstanding('{"query": "banana smoothie recipe", "variants": []}', 'What is SPV?'),
    ).toBeUndefined();
  });

  it('accepts a rewrite anchored by an acronym the user wrote', () => {
    const u = parseQueryUnderstanding(
      '{"query": "Digital Asset Recovery (DAR) framework", "variants": []}',
      'What is DAR?',
    );
    expect(u?.query).toBe('Digital Asset Recovery (DAR) framework');
  });

  it('accepts a follow-up rewrite anchored by the conversation context', () => {
    const u = parseQueryUnderstanding(
      '{"query": "compare the 2010 alert key system with Network Access Rules and Digital Asset Recovery", "variants": [], "followup": true}',
      'Is that comparable to NAR/DAR?',
      'What was the purpose for the alert key?',
    );
    expect(u?.query).toContain('alert key');
  });
});

describe('rewriteCacheKey', () => {
  it('normalises case and punctuation, and changes with the prior context', () => {
    expect(rewriteCacheKey('What is X?')).toBe(rewriteCacheKey('what  is  x'));
    expect(rewriteCacheKey('What is X?')).not.toBe(rewriteCacheKey('What is X?', 'prior question'));
  });
});

describe('RewriteCache', () => {
  it('round-trips a stored understanding and misses unknown keys', () => {
    const cache = new RewriteCache();
    const value = { query: 'q', variants: [], followUp: false };
    cache.set('k', value);
    expect(cache.get('k')).toEqual(value);
    expect(cache.get('unknown')).toBeUndefined();
  });

  it('evicts the oldest entry beyond capacity', () => {
    const cache = new RewriteCache(2);
    cache.set('a', { query: 'a', variants: [], followUp: false });
    cache.set('b', { query: 'b', variants: [], followUp: false });
    cache.set('c', { query: 'c', variants: [], followUp: false });
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('c')).toBeDefined();
  });
});

describe('isPurelyPhatic', () => {
  it('matches standalone social niceties without a question mark', () => {
    for (const msg of ['Thanks', 'Thank you!', 'Hello', 'Hi Satoshi', 'Got it.', 'Cheers!', 'Bye']) {
      expect(isPurelyPhatic(msg)).toBe(true);
    }
  });

  it('rejects mixed messages and real questions', () => {
    for (const msg of ['Thanks! What about SPV?', 'Hello, how does mining work?', 'Thanks?', 'BRC-100']) {
      expect(isPurelyPhatic(msg)).toBe(false);
    }
  });
});

describe('needs_retrieval routing', () => {
  it('parses needs_retrieval: false for meta-feedback without requiring a query', () => {
    const u = parseQueryUnderstanding(
      '{"needs_retrieval": false, "query": "", "variants": [], "followup": true}',
      'Summarise that in 3 bullets',
      'What is SPV?',
    );
    expect(u).toEqual({
      query: 'Summarise that in 3 bullets',
      variants: [],
      followUp: true,
      needsRetrieval: false,
    });
  });
});
