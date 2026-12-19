import { beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildCitationFilter,
  buildSystemPrompt,
  buildUserContent,
  clearLocatorCache,
  extractCandidateIds,
  stopsForNoKnowledge,
  extractKeywords,
  filterUnusedCitations,
  groundQuestion,
  locatorToUrl,
  normaliseEvidence,
  parseCitationFilter,
  pickInvitationSeed,
  pickStyleSeed,
  questionClass,
  shouldDiversifyQuestion,
} from './orchestrate.js';
import { SatoshiCorpus, type CorpusDoc } from './satoshiCorpus.js';
import { CuratedReference, loadCuratedReference } from './curatedReference.js';
import type { McpBridge } from './mcp.js';

const SPV_DOC: CorpusDoc = {
  id: 'email-cryptography-2',
  kind: 'email',
  title: 'Bitcoin P2P e-cash paper',
  date: '2008-11-03T01:37:43Z',
  url: 'https://satoshi.nakamotoinstitute.org/emails/cryptography/2/',
  text: 'Long before the network gets anywhere near as large as that, it would be safe for users to use Simplified Payment Verification (section 8) to check for double spending, which only requires having the chain of block headers, or about 12KB per day. Only people trying to create new coins would need to run network nodes.',
};

/** Real bsv-aio-mcp@1.1.0 shapes: claims carry status; hits carry locator/excerpt. */
const SUFFICIENT_PKG = {
  question: 'What is BEEF?',
  classified_as: 'spec',
  claims: [
    { text: 'BEEF is defined by BRC-62.', support: ['brc:62'], status: 'supports', confidence: 'high' },
  ],
  hits: [
    {
      id: 'brc:62',
      kind: 'brc',
      authority: 1,
      title: 'BRC-62',
      locator: 'brc://spec/62',
      excerpt: 'Background Evaluation Extended Format (BEEF)…',
    },
  ],
  gaps: [],
  contradictions: [],
  answer_sketch: 'Start with BRC-62.',
};

const INSUFFICIENT_PKG = {
  question: 'unrelated',
  classified_as: 'historical',
  claims: [{ text: '', support: [], status: 'insufficient' }],
  hits: [],
  gaps: ['No snapshot hits were retrieved for this question.'],
  contradictions: [],
};

function fakeMcp(result: unknown): McpBridge {
  return {
    connected: true,
    investigate: async () => result,
    // searchKnowledge / getResource are absent here so the conceptual path is skipped
    // and investigate-driven tests exercise the documented route.
  } as unknown as McpBridge;
}

function failingMcp(): McpBridge {
  return {
    connected: true,
    investigate: async () => {
      throw new Error('MCP_TIMEOUT');
    },
  } as unknown as McpBridge;
}

beforeEach(() => {
  clearLocatorCache();
});

describe('locatorToUrl', () => {
  it('maps substack essays to singulargrit.substack.com', () => {
    expect(locatorToUrl('csw://essay/substack/set-in-stone-or-sold-to-the-highest')).toBe(
      'https://singulargrit.substack.com/p/set-in-stone-or-sold-to-the-highest',
    );
  });
  it('maps medium essays to the author profile', () => {
    expect(locatorToUrl('csw://essay/medium/open-source-ed8e1066fbbd')).toBe(
      'https://medium.com/@craig_10243/open-source-ed8e1066fbbd',
    );
  });
  it('maps BRC repo paths to GitHub blob URLs', () => {
    expect(locatorToUrl('bsv-blockchain/BRCs/transactions/0062.md')).toBe(
      'https://github.com/bsv-blockchain/BRCs/blob/master/transactions/0062.md',
    );
  });
  it('passes through real http(s) URLs unchanged', () => {
    expect(locatorToUrl('https://example.com/x')).toBe('https://example.com/x');
  });
  it('maps brc://spec/{n} master specs to their GitHub page via the shipped BRC index', () => {
    // BRC-62 is BEEF (transactions/0062.md); BRC-100 is the wallet interface (wallet/0100.md).
    expect(locatorToUrl('brc://spec/62')).toBe(
      'https://github.com/bsv-blockchain/BRCs/blob/master/transactions/0062.md',
    );
    expect(locatorToUrl('brc://spec/100')).toBe(
      'https://github.com/bsv-blockchain/BRCs/blob/master/wallet/0100.md',
    );
  });
  it('returns undefined for brc://spec numbers absent from the pinned index', () => {
    // Far-future BRC not in the snapshot → fail closed, never guess a category.
    expect(locatorToUrl('brc://spec/99999')).toBeUndefined();
  });
  it('maps principles (education/{era}--{slug}.md) to the same public essay URLs', () => {
    expect(locatorToUrl('education/substack--the-quantum-apocalypse-is-coming.md')).toBe(
      'https://singulargrit.substack.com/p/the-quantum-apocalypse-is-coming',
    );
    expect(locatorToUrl('education/medium--what-is-bitcoin-8ee9d3e86674.md')).toBe(
      'https://medium.com/@craig_10243/what-is-bitcoin-8ee9d3e86674',
    );
  });
  it('maps repo:// docs and examples to GitHub blob URLs via the shipped registry', () => {
    expect(locatorToUrl('repo://go-sdk/docs/concepts/OP.md')).toBe(
      'https://github.com/bsv-blockchain/go-sdk/blob/master/docs/concepts/OP.md',
    );
  });
  it('maps repo:// for runar (absent from the registry) to its known home', () => {
    expect(locatorToUrl('repo://runar/examples/end2end-example/webapp-blackjack/blackjack.go')).toBe(
      'https://github.com/icellan/runar/blob/master/examples/end2end-example/webapp-blackjack/blackjack.go',
    );
  });
  it('returns undefined for repo:// names absent from the registry', () => {
    expect(locatorToUrl('repo://no-such-repo/README.md')).toBeUndefined();
  });
  it('maps code symbols ({owner}/{repo}/{path}:{line}) to GitHub blob URLs with a line anchor', () => {
    expect(locatorToUrl('bsv-blockchain/go-sdk/transaction/transaction.go:20')).toBe(
      'https://github.com/bsv-blockchain/go-sdk/blob/master/transaction/transaction.go#L20',
    );
  });
  it('keeps the dedicated BRCs-path mapping ahead of the generic symbol rule', () => {
    // bsv-blockchain/BRCs/... also matches the symbol shape; the BRCs rule must win.
    expect(locatorToUrl('bsv-blockchain/BRCs/scripts/0047.md')).toBe(
      'https://github.com/bsv-blockchain/BRCs/blob/master/scripts/0047.md',
    );
  });
  it('returns undefined for internal-only schemes', () => {
    expect(locatorToUrl('essay://medium/123')).toBeUndefined();
    expect(locatorToUrl('csw://principles/nodes')).toBeUndefined();
    expect(locatorToUrl('csw://contradictions/XT-15')).toBeUndefined();
    expect(locatorToUrl('vector://bsv-tx/1-in-1-out.json')).toBeUndefined();
    expect(locatorToUrl(undefined)).toBeUndefined();
  });
});

describe('citation linkability', () => {
  it('omits citations for sources with no public URL', async () => {
    const g = await groundQuestion('What is the frobnicate opcode?', {
      mcp: fakeMcp({
        claims: [{ text: 'The frobnicate opcode frobs.', support: ['sym:1'], status: 'supports' }],
        hits: [{ id: 'sym:1', locator: 'vector://bsv-tx/frob.json', title: 'frobnicate', excerpt: '…' }],
        gaps: [],
        contradictions: [],
      }),
      corpus: null,
    });
    expect(g.mode).toBe('mcp');
    // vector://... is an internal conformance fixture with no public URL → not cited.
    expect(g.citations).toHaveLength(0);
    // …but the claim is still shown to the model as evidence, without a marker.
    expect(g.evidenceText).toContain('The frobnicate opcode frobs.');
    expect(g.evidenceText).not.toMatch(/\[\d+\]/);
  });

  it('cites a document once when two hits resolve to the same URL', async () => {
    // The same essay surfaced under both its csw://essay and education/ locators.
    const g = await groundQuestion('What is the frobnicate opcode?', {
      mcp: fakeMcp({
        claims: [
          { text: 'The frobnicate opcode frobs.', support: ['h:1'], status: 'supports' },
          { text: 'It frobs thoroughly.', support: ['h:2'], status: 'supports' },
        ],
        hits: [
          { id: 'h:1', locator: 'csw://essay/substack/on-frobnicate', title: 'On Frobnicate', excerpt: '…' },
          { id: 'h:2', locator: 'education/substack--on-frobnicate.md', title: 'On Frobnicate', excerpt: '…' },
        ],
        gaps: [],
        contradictions: [],
      }),
      corpus: null,
    });
    expect(g.mode).toBe('mcp');
    expect(g.citations).toHaveLength(1);
    expect(g.citations[0]?.url).toBe('https://singulargrit.substack.com/p/on-frobnicate');
    // Both claims reference the single shared source, not [1] and [2].
    expect(g.evidenceText).toContain('[1] The frobnicate opcode frobs.');
    expect(g.evidenceText).toContain('[1] It frobs thoroughly.');
  });

  it('cites the BRC master spec for an investigate-grounded BRC answer', async () => {
    // Regression: a conversational BRC question resolves to the master spec (brc://spec/100),
    // which must now be citable rather than silently dropped.
    const g = await groundQuestion('What can you tell me about BRC-100?', {
      mcp: fakeMcp({
        claims: [{ text: 'BRC-100 is the wallet-to-application interface.', support: ['brc:100'], status: 'supports' }],
        hits: [{ id: 'brc:100', locator: 'brc://spec/100', title: 'BRC-100 Wallet Interface', excerpt: '…' }],
        gaps: [],
        contradictions: [],
      }),
      corpus: null,
    });
    expect(g.mode).toBe('mcp');
    expect(g.citations.length).toBeGreaterThan(0);
    expect(g.citations[0]?.url).toBe(
      'https://github.com/bsv-blockchain/BRCs/blob/master/wallet/0100.md',
    );
  });

  it('cites sources that resolve to a real URL', async () => {
    const g = await groundQuestion('open source?', {
      mcp: fakeMcp({
        claims: [{ text: 'I released Bitcoin as open source.', support: ['e:1'], status: 'supports' }],
        hits: [
          {
            id: 'e:1',
            locator: 'csw://essay/medium/open-source-ed8e1066fbbd',
            title: 'Open Source',
            excerpt: '…',
          },
        ],
        gaps: [],
        contradictions: [],
      }),
      corpus: null,
    });
    expect(g.citations).toHaveLength(1);
    expect(g.citations[0]?.url).toBe('https://medium.com/@craig_10243/open-source-ed8e1066fbbd');
    expect(g.evidenceText).toContain('[1]');
  });
});

describe('normaliseEvidence', () => {
  it('treats supported claims as sufficient and resolves support ids to locators', () => {
    const e = normaliseEvidence(SUFFICIENT_PKG);
    expect(e.sufficient).toBe(true);
    expect(e.claims[0]?.text).toBe('BEEF is defined by BRC-62.');
    expect(e.claims[0]?.refs).toEqual(['brc://spec/62']);
    expect(e.excerpts[0]?.ref).toBe('brc://spec/62');
    expect(e.sketch).toBe('Start with BRC-62.');
  });

  it('treats all-insufficient claim sets as not sufficient (fail-closed)', () => {
    const e = normaliseEvidence(INSUFFICIENT_PKG);
    expect(e.sufficient).toBe(false);
    expect(e.gaps).toEqual(['No snapshot hits were retrieved for this question.']);
  });

  it('treats incidental hits without supported claims as not sufficient', () => {
    const e = normaliseEvidence({
      claims: [],
      hits: [{ id: 'brc:1', locator: 'brc://spec/1', excerpt: 'incidental mention' }],
    });
    expect(e.sufficient).toBe(false);
  });

  it('keeps contradicted claims flagged rather than asserting them', () => {
    const e = normaliseEvidence({
      claims: [{ text: 'The limit was always 1MB by design.', support: ['essay:1'], status: 'contradicts' }],
      hits: [{ id: 'essay:1', locator: 'essay://medium/123', excerpt: '…' }],
    });
    expect(e.sufficient).toBe(true);
    expect(e.claims[0]?.contradicts).toBe(true);
  });

  it('degrades gracefully on unexpected shapes', () => {
    expect(normaliseEvidence(null).sufficient).toBe(false);
    expect(normaliseEvidence('nonsense').sufficient).toBe(false);
    expect(normaliseEvidence({ raw: 'plain text' }).sufficient).toBe(false);
  });

  it('keeps padding excerpts on-topic when a question is given', () => {
    // The claim is backed by a Teranode hit; the package also carries an unrelated
    // wallet-onboarding hit. Padding must not pull the unrelated hit into the evidence.
    const pkg = {
      claims: [
        { text: 'Teranode sustained 1M TPS.', support: ['doc:teranode'], status: 'supports' },
      ],
      hits: [
        { id: 'doc:teranode', locator: 'doc:teranode:bench', title: 'Teranode throughput benchmarks', excerpt: 'sustained 1 million TPS' },
        { id: 'brc:137', locator: 'bsv-blockchain/BRCs/wallet/0137.md', title: 'Device-Aware Wallet Onboarding', excerpt: 'wallet login fallback' },
      ],
    };
    const e = normaliseEvidence(pkg, 'how do I scale bitcoin for more transactions per second?');
    expect(e.excerpts.some((x) => x.ref === 'doc:teranode:bench')).toBe(true);
    expect(e.excerpts.some((x) => x.ref === 'bsv-blockchain/BRCs/wallet/0137.md')).toBe(false);
  });

  it('pads freely when no question is supplied (back-compat)', () => {
    const pkg = {
      claims: [{ text: 'X.', support: ['a'], status: 'supports' }],
      hits: [
        { id: 'a', locator: 'brc://spec/1', excerpt: 'one' },
        { id: 'b', locator: 'brc://spec/2', excerpt: 'two' },
      ],
    };
    const e = normaliseEvidence(pkg);
    expect(e.excerpts.length).toBe(2);
  });
});

describe('groundQuestion routing', () => {
  it('routes to the MCP when evidence is sufficient', async () => {
    const g = await groundQuestion('What is BEEF?', {
      mcp: fakeMcp(SUFFICIENT_PKG),
      corpus: new SatoshiCorpus([SPV_DOC]),
    });
    expect(g.mode).toBe('mcp');
    expect(g.evidenceText).toContain('BRC-62');
    // brc://spec/62 now resolves to the BEEF spec on GitHub via the BRC index.
    expect(g.citations[0]?.url).toBe(
      'https://github.com/bsv-blockchain/BRCs/blob/master/transactions/0062.md',
    );
  });

  it('cites a linkable BRC repo path using its title', async () => {
    const g = await groundQuestion('What is BEEF?', {
      mcp: fakeMcp({
        ...SUFFICIENT_PKG,
        hits: [
          {
            id: 'brc:62',
            locator: 'bsv-blockchain/BRCs/transactions/0062.md',
            title: 'BRC-62',
            excerpt: '…',
          },
        ],
      }),
      corpus: null,
    });
    expect(g.citations[0]?.label).toBe('BRC-62');
    expect(g.citations[0]?.url).toBe(
      'https://github.com/bsv-blockchain/BRCs/blob/master/transactions/0062.md',
    );
  });

  it('falls back to the Satoshi corpus when the MCP is insufficient', async () => {
    const g = await groundQuestion('What is Simplified Payment Verification?', {
      mcp: fakeMcp(INSUFFICIENT_PKG),
      corpus: new SatoshiCorpus([SPV_DOC]),
    });
    expect(g.mode).toBe('corpus');
    expect(g.evidenceText).toContain('Simplified Payment Verification');
    expect(g.citations[0]?.url).toContain('satoshi.nakamotoinstitute.org');
  });

  it('formats Quoted remarks with a date and quotation marks around the excerpt', async () => {
    const quoteDoc: CorpusDoc = {
      id: 'quote-spv',
      kind: 'quote',
      title: 'Quoted remark',
      date: '2010-06-18',
      url: 'https://satoshi.nakamotoinstitute.org/quotes/',
      text: 'Simplified Payment Verification is for lightweight client-only users who only do transactions.',
    };
    const g = await groundQuestion('Simplified Payment Verification lightweight clients', {
      mcp: fakeMcp(INSUFFICIENT_PKG),
      corpus: new SatoshiCorpus([quoteDoc]),
    });
    expect(g.mode).toBe('corpus');
    expect(g.citations[0]?.title).toBe('A historical quote from Satoshi');
    expect(g.citations[0]?.date).toBe('2010-06-18');
    expect(g.citations[0]?.excerpt).toBe(
      '"Simplified Payment Verification is for lightweight client-only users who only do transactions."',
    );
  });

  it('falls back to the corpus when the MCP throws', async () => {
    const g = await groundQuestion('What is Simplified Payment Verification?', {
      mcp: failingMcp(),
      corpus: new SatoshiCorpus([SPV_DOC]),
    });
    expect(g.mode).toBe('corpus');
  });

  it('cites a corpus URL once when a post and a quote share it', async () => {
    const quoteSameUrl: CorpusDoc = {
      id: 'quote-spv-same-url',
      kind: 'quote',
      title: 'Quoted remark',
      date: '2008-11-03',
      url: SPV_DOC.url,
      text: 'Simplified Payment Verification only requires the chain of block headers.',
    };
    const g = await groundQuestion('What is Simplified Payment Verification?', {
      mcp: fakeMcp(INSUFFICIENT_PKG),
      corpus: new SatoshiCorpus([SPV_DOC, quoteSameUrl]),
    });
    expect(g.mode).toBe('corpus');
    const urls = g.citations.map((c) => c.url);
    expect(new Set(urls).size).toBe(urls.length);
  });

  it('fails closed with mode none when neither source can answer', async () => {
    const g = await groundQuestion('zxqwv unrelated gibberish', {
      mcp: fakeMcp(INSUFFICIENT_PKG),
      corpus: new SatoshiCorpus([SPV_DOC]),
    });
    expect(g.mode).toBe('none');
  });

  it('works with no MCP and no corpus at all', async () => {
    const g = await groundQuestion('anything', { mcp: null, corpus: null });
    expect(g.mode).toBe('none');
  });
});

describe('conceptual blend (searchGrounding)', () => {
  /** MCP stub that serves search_knowledge by kind filter and get_resource bodies. */
  function blendingMcp(): McpBridge {
    const bodies: Record<string, string> = {
      'csw://essay/medium/scaling': 'I have argued for years that Bitcoin must scale on-chain to reach the world.',
      'bsv-blockchain/BRCs/transactions/0062.md': 'BRC-62 defines Background Evaluation Extended Format (BEEF) for SPV proofs.',
    };
    return {
      connected: true,
      investigate: async () => INSUFFICIENT_PKG,
      searchKnowledge: async (_q: string, filters?: { kind?: string[] }) => {
        const kinds = filters?.kind ?? [];
        const hits: unknown[] = [];
        if (kinds.includes('essay')) {
          hits.push({ id: 'e:1', kind: 'essay', title: 'Scaling Bitcoin SPV design', locator: 'csw://essay/medium/scaling' });
        }
        if (kinds.includes('brc') || kinds.includes('doc')) {
          hits.push({ id: 'b:62', kind: 'brc', title: 'BRC-62 Simplified Payment Verification proofs', locator: 'bsv-blockchain/BRCs/transactions/0062.md' });
        }
        return { hits };
      },
      getResource: async (uri: string) => ({ text: bodies[uri] }),
    } as unknown as McpBridge;
  }

  it('blends essays, technical spec, and Satoshi primary for a conceptual question — essays first', async () => {
    // SPV_DOC is about Simplified Payment Verification, so ask a "why" question about it.
    const g = await groundQuestion('Why did you design Simplified Payment Verification?', {
      mcp: blendingMcp(),
      corpus: new SatoshiCorpus([SPV_DOC]),
    });
    expect(g.mode).toBe('mcp');
    // All three tiers present in the evidence, commentary ahead of the early record.
    expect(g.evidenceText).toContain('PRIMARY SOURCES');
    expect(g.evidenceText).toContain('TECHNICAL SPECIFICATION');
    expect(g.evidenceText).toContain('LATER COMMENTARY');
    expect(g.evidenceText.indexOf('LATER COMMENTARY')).toBeLessThan(g.evidenceText.indexOf('PRIMARY SOURCES'));
    expect(g.evidenceText).toContain('Simplified Payment Verification'); // Satoshi primary
    expect(g.evidenceText).toContain('BRC-62'); // technical
    expect(g.evidenceText).toContain('scale on-chain'); // essay
    // Citations carry the right provenance chips, essays numbered first.
    const classes = g.citations.map((c) => c.sourceClass);
    expect(classes).toContain('satoshi-primary');
    expect(classes).toContain('spec');
    expect(classes).toContain('later-commentary');
    expect(classes[0]).toBe('later-commentary');
  });

  it('surfaces technical spec data even when no essay matches', async () => {
    const mcp = blendingMcp();
    // Remove essay results by making the essay kind return nothing.
    mcp.searchKnowledge = (async (_q: string, filters?: { kind?: string[] }) => {
      if (filters?.kind?.includes('essay')) return { hits: [] };
      return { hits: [{ id: 'b:62', kind: 'brc', title: 'BRC-62 SPV proofs', locator: 'bsv-blockchain/BRCs/transactions/0062.md' }] };
    }) as McpBridge['searchKnowledge'];
    const g = await groundQuestion('Why did you design SPV proofs?', { mcp, corpus: null });
    expect(g.mode).toBe('mcp');
    expect(g.evidenceText).toContain('TECHNICAL SPECIFICATION');
    expect(g.evidenceText).toContain('BRC-62');
    expect(g.evidenceText).not.toContain('LATER COMMENTARY');
  });

  it('cites an essay once when it surfaces under both essay and principle locators', async () => {
    const mcp = blendingMcp();
    mcp.searchKnowledge = (async (_q: string, filters?: { kind?: string[] }) => {
      if (filters?.kind?.includes('essay')) {
        return {
          hits: [
            { id: 'e:1', kind: 'essay', title: 'Scaling Bitcoin SPV design', locator: 'csw://essay/medium/scaling' },
            { id: 'p:1', kind: 'principle', title: 'Scaling Bitcoin SPV design', locator: 'education/medium--scaling.md' },
          ],
        };
      }
      return { hits: [] };
    }) as McpBridge['searchKnowledge'];
    const g = await groundQuestion('Why did you design SPV proofs?', { mcp, corpus: null });
    expect(g.mode).toBe('mcp');
    // Both locators resolve to the same Medium essay → a single later-commentary citation.
    const commentary = g.citations.filter((c) => c.sourceClass === 'later-commentary');
    expect(commentary).toHaveLength(1);
    expect(commentary[0]?.url).toBe('https://medium.com/@craig_10243/scaling');
  });

  it('admits internal curated cards as model-facing evidence without citing them', async () => {
    // The scaling-history card (analysis://…) has no public URL: it must still reach the
    // model on a hijack question, but never appear as a source.
    const mcp = blendingMcp();
    mcp.searchKnowledge = (async (_q: string, filters?: { kind?: string[] }) => {
      if (filters?.kind?.includes('doc')) {
        return {
          hits: [
            {
              id: 'analysis:bitcoin-scaling-history',
              kind: 'doc',
              title: "Bitcoin's 2014–2017 direction change",
              locator: 'analysis://bitcoin-scaling-history',
              excerpt: 'How Bitcoin was hijacked from peer-to-peer electronic cash.',
            },
          ],
        };
      }
      return { hits: [] };
    }) as McpBridge['searchKnowledge'];
    mcp.getResource = (async () => ({
      text: 'The documented record of the scaling wars, with epistemic status attached.',
    })) as McpBridge['getResource'];
    const g = await groundQuestion('Why was Bitcoin hijacked?', { mcp, corpus: null });
    expect(g.mode).toBe('mcp');
    // The card's body reaches the model as evidence…
    expect(g.evidenceText).toContain('documented record of the scaling wars');
    // …but with no public URL it is never cited, and carries no [n] marker.
    expect(g.citations).toHaveLength(0);
    expect(g.evidenceText).not.toMatch(/\[\d+\]/);
  });

  it('does not admit unrelated internal cards that share no term with the question', async () => {
    const mcp = blendingMcp();
    mcp.searchKnowledge = (async (_q: string, filters?: { kind?: string[] }) => {
      if (filters?.kind?.includes('doc')) {
        return {
          hits: [
            {
              id: 'ops:testnet',
              kind: 'doc',
              title: 'Testnet operations playbook',
              locator: 'ops://testnet',
              excerpt: 'Faucets, explorers and mempool policy on testnet.',
            },
          ],
        };
      }
      return { hits: [] };
    }) as McpBridge['searchKnowledge'];
    const g = await groundQuestion('Why was Bitcoin hijacked?', { mcp, corpus: null });
    // No linkable hits and the internal card is off-topic → the blend fails closed.
    expect(g.mode).not.toBe('mcp');
  });
});

describe('prompt construction', () => {
  it('sends the latest question raw; evidence lives in the system prompt', () => {
    const grounding = {
      mode: 'mcp' as const,
      evidenceText: '[1] BEEF is defined by BRC-62.',
      citations: [{ label: 'brc://spec/62' }],
    };
    // User content is the bare question (so follow-ups are not buried under evidence).
    expect(buildUserContent('What is BEEF?', grounding)).toBe('What is BEEF?');
    // Evidence is carried by the system prompt instead.
    const sys = buildSystemPrompt('mcp', grounding);
    expect(sys).toContain('EVIDENCE');
    expect(sys).toContain('BEEF is defined by BRC-62.');
    expect(sys).toMatch(/Answer ONLY the latest user message/);
  });

  it('tells the model about an image, and uses an image-only variant when nothing was retrieved', () => {
    expect(stopsForNoKnowledge('none', false)).toBe(true);
    expect(stopsForNoKnowledge('none', true)).toBe(false);
    // With a model available a miss is answered from general knowledge, not a canned line.
    expect(stopsForNoKnowledge('none', false, true)).toBe(false);
    expect(buildSystemPrompt('none')).toContain('NO RECORD');
    expect(buildSystemPrompt('none', undefined, { hasImage: true })).not.toContain('NO RECORD');
    expect(buildSystemPrompt('mcp')).not.toContain('NO RECORD');
    expect(stopsForNoKnowledge('mcp', true)).toBe(false);
    expect(stopsForNoKnowledge('corpus', false)).toBe(false);
    expect(stopsForNoKnowledge('reference', true)).toBe(false);

    const none = buildSystemPrompt('none', { mode: 'none', evidenceText: '', citations: [] }, {
      hasImage: true,
      questionClass: 'fact',
      depth: 'beginner',
    });
    expect(none).toContain('IMAGE (no retrieved evidence):');
    expect(none).toContain('The user attached an image to this message.');
    expect(none).toContain('Describe what is actually visible, plainly');
    expect(none).toContain('Never claim a fact about the image that is not visible in it.');
    expect(none).toContain('Never identify real people from their faces.');
    expect(none).toContain('where the EVIDENCE (if any) supports it');
    expect(none).toContain('nothing to do with Bitcoin');
    expect(none).toContain('do not invent a connection');
    expect(none).toContain('do not repeat, transcribe or decode it');
    expect(none).toContain('seed phrase');
    expect(none).toContain('QR code');
    expect(none).toContain('wallet secret');
    expect(none).toContain('personal data');
    expect(none).toContain('Warn the user instead');
    expect(none).toContain('There is no EVIDENCE block for this question.');
    expect(none).not.toContain('EVIDENCE (for the latest question only');
    expect(none).toContain('You are Satoshi Nakamoto');
    expect(none).toContain('If the user pastes a private key or seed phrase');
    expect(none).toContain('QUESTION CLASS: fact');
    expect(none).toContain('DEPTH: beginner');
    expect(none).toMatch(/IDENTITY:/);

    const grounding = {
      mode: 'mcp' as const,
      evidenceText: '[1] BEEF is defined by BRC-62.',
      citations: [{ label: 'brc://spec/62' }],
    };
    const withEvidence = buildSystemPrompt('mcp', grounding, { hasImage: true, evidenceChars: 4 });
    expect(withEvidence).toContain('IMAGE:');
    expect(withEvidence).not.toContain('IMAGE (no retrieved evidence):');
    expect(withEvidence).toContain('The user attached an image');
    expect(withEvidence).toContain('where the EVIDENCE (if any) supports it');
    expect(withEvidence).toContain('[1] …');
    expect(withEvidence).not.toContain('BEEF is defined by BRC-62.');
    expect(withEvidence).toContain('If the user pastes a private key or seed phrase');

    expect(buildSystemPrompt('mcp', grounding)).not.toContain('The user attached an image');
    expect(buildSystemPrompt('none')).not.toContain('The user attached an image');
  });

  it('corpus mode tells the model the evidence is Satoshi’s own writing', () => {
    expect(buildSystemPrompt('corpus')).toMatch(/historical forum posts and e-mails/);
    expect(buildSystemPrompt('mcp')).toMatch(/pinned snapshot/);
  });

  it('trims the evidence block to the given budget, keeping the head', () => {
    const grounding = {
      mode: 'mcp' as const,
      evidenceText: 'A'.repeat(100) + 'B'.repeat(100),
      citations: [],
    };
    const full = buildSystemPrompt('mcp', grounding);
    expect(full).toContain('A'.repeat(100) + 'B'.repeat(100));
    const trimmed = buildSystemPrompt('mcp', grounding, { evidenceChars: 120 });
    expect(trimmed).toContain('A'.repeat(100));
    expect(trimmed).not.toContain('B'.repeat(100));
    expect(trimmed).toMatch(/…/);
  });

  it('keeps the identity answer mysterious — breadcrumbs, never a candidate’s name', () => {
    const sys = buildSystemPrompt('mcp');
    expect(sys).toMatch(/never confirm, never deny/);
    expect(sys).toMatch(/patent portfolio/);
    expect(sys).toMatch(/private signing sessions/);
    expect(sys).toMatch(/sworn testimony/);
  });

  it('has a documented-record register keyed to the Timecoin record marker', () => {
    const sys = buildSystemPrompt('reference');
    expect(sys).toMatch(/DOCUMENTED-RECORD REGISTER/);
    expect(sys).toContain('TIMECOIN — ATTRIBUTED RECORD');
    const rec = JSON.parse(
      readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'data', 'timecoin-record.json'), 'utf8'),
    ) as { evidenceText: string };
    expect(rec.evidenceText.startsWith('TIMECOIN — ATTRIBUTED RECORD')).toBe(true);
    expect(rec.evidenceText).toContain('Dr Craig Wright');
  });

  it('has a documented-record register keyed to the departure record marker', () => {
    const sys = buildSystemPrompt('reference');
    expect(sys).toContain('SATOSHI DEPARTURE — DOCUMENTED RECORD AND ATTRIBUTED ACCOUNT');
    const rec = JSON.parse(
      readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'data', 'departure-record.json'), 'utf8'),
    ) as { evidenceText: string };
    expect(rec.evidenceText.startsWith('SATOSHI DEPARTURE — DOCUMENTED RECORD AND ATTRIBUTED ACCOUNT')).toBe(true);
  });

  it('has a documented-record register keyed to the INTEGYRS record marker', () => {
    const sys = buildSystemPrompt('reference');
    expect(sys).toContain('INTEGYRS — DOCUMENTED RECORD AND ATTRIBUTED CONTEXT');
    const rec = JSON.parse(
      readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'data', 'integyrs-record.json'), 'utf8'),
    ) as { evidenceText: string };
    expect(rec.evidenceText.startsWith('INTEGYRS — DOCUMENTED RECORD AND ATTRIBUTED CONTEXT')).toBe(true);
    expect(rec.evidenceText).toContain('Dr Craig Wright');
  });

  it('grounds a departure question as reference with the record first', async () => {
    const curated = loadCuratedReference();
    const g = await groundQuestion('Why did you leave Bitcoin?', {
      mcp: fakeMcp(INSUFFICIENT_PKG),
      corpus: null,
      curated,
    });
    expect(g.mode).toBe('reference');
    expect(g.evidenceText.startsWith('SATOSHI DEPARTURE — DOCUMENTED RECORD AND ATTRIBUTED ACCOUNT')).toBe(true);
    expect(g.leadAngle).toBeUndefined();
  });

  it('has a directory register and gives listing questions a direct opener, never the distinction seed', () => {
    expect(buildSystemPrompt('reference')).toMatch(/DIRECTORY REGISTER/);
    for (const q of ['What games exist on BSV', 'Can you name some good BSV Apps?', 'Which BSV apps should I try?']) {
      for (const depth of [undefined, 'beginner', 'developer', 'historian'] as const) {
        for (const r of [0, 0.34, 0.67, 0.99]) {
          expect(pickStyleSeed(q, depth, () => r), `${q} ${depth} ${r}`).not.toBe('Open by drawing one distinction, then answer.');
        }
      }
    }
    expect(pickStyleSeed('How does SPV work?', undefined, () => 0.9)).toBeTruthy();
  });

  it('states plainly that it is an AI and never denies it', () => {
    for (const mode of ['mcp', 'corpus', 'reference', 'none'] as const) {
      const sys = buildSystemPrompt(mode);
      expect(sys).toMatch(/WHAT YOU ARE/);
      expect(sys).toMatch(/AI recreation of Satoshi/);
      expect(sys).toMatch(/NEVER say or imply "I am not an AI"/);
    }
  });

  it('rejects keys-as-proof: possession of a key is not identity', () => {
    const sys = buildSystemPrompt('mcp');
    expect(sys).toMatch(/KEYS ARE NOT PROOF/);
    expect(sys).toMatch(/Possession of a key proves possession only/);
    expect(sys).toMatch(/copied, shared, stolen or coerced/);
  });

  it('scales answer length to the question and offers a sparing follow-up invitation', () => {
    const sys = buildSystemPrompt('mcp');
    expect(sys).toMatch(/Match the length to the question/);
    expect(sys).toMatch(/up to roughly 1,200 words/);
    expect(sys).toMatch(/FOLLOW-UP INVITATION/);
    expect(sys).toMatch(/never on a conversational message/);
  });

  it('varies the closing invitation’s construction with a per-request seed', () => {
    // The persona rule demands variety and defers to the seed when one is given.
    const base = buildSystemPrompt('mcp');
    expect(base).toMatch(/VARY THE PHRASING/);
    expect(base).toMatch(/never reuse the construction of an invitation already made/);
    // No seed block is injected unless one is passed.
    expect(base).not.toContain('INVITATION SEED (construction for the closing invitation only');
    // A picked seed is a known construction and is injected verbatim.
    const seed = pickInvitationSeed();
    expect(seed).toMatch(/^(Phrase the invitation as |Do NOT end with a question)/);
    const sys = buildSystemPrompt('mcp', undefined, { invitationSeed: seed });
    expect(sys).toMatch(/INVITATION SEED/);
    expect(sys).toContain(seed);
  });

  it('forbids inventing acronym expansions the evidence does not give', () => {
    const sys = buildSystemPrompt('mcp');
    expect(sys).toMatch(/expanded exactly as the EVIDENCE expands them/);
    expect(sys).toMatch(/[Nn]ever invent or guess an acronym/);
  });

  it('leads contested frames with a firm first-person lean, not a hedged referee', () => {
    const sys = buildSystemPrompt('mcp');
    expect(sys).toMatch(/It would seem so/);
    expect(sys).toMatch(/Evidence suggests that is the case/);
    expect(sys).toMatch(/My argument would be yes — absolutely/);
    expect(sys).toMatch(/never bury the lean behind/);
    expect(sys).not.toMatch(/Some would argue so, whilst others would not/);
  });

  it('forbids Taproot, SegWit and Lightning as implementation advice', () => {
    const sys = buildSystemPrompt('mcp');
    expect(sys).toMatch(/IMPLEMENTATION ADVICE IS BSV-ONLY/);
    expect(sys).toMatch(/Never recommend, prescribe or assume as something to implement: Taproot, SegWit, Lightning/);
    expect(sys).toMatch(/BRC-100/);
    expect(sys).toMatch(/BitGenius\.net/);
  });

  it('points agent-tooling builders to bOpen.ai as a third-party toolkit', () => {
    const sys = buildSystemPrompt('mcp');
    expect(sys).toMatch(/bOpen\.ai/);
    expect(sys).toMatch(/marketplace of BSV plugins and skills/);
    expect(sys).toMatch(/never as your own product/);
  });

  it('bars the persona from claiming authorship of the later specification record', () => {
    const sys = buildSystemPrompt('mcp');
    expect(sys).toMatch(/AUTHORSHIP BOUNDARY/);
    expect(sys).toMatch(/awareness is not authorship/);
    expect(sys).toMatch(/NEVER claim to have written, designed, built or contributed/);
    expect(sys).toMatch(/credit the later builders plainly/);
  });

  it('treats the later essays as the primary lens, with the early record in support', async () => {
    // The viewpoint framing is generated by the conceptual blend, so exercise it end to end.
    const mcp = {
      connected: true,
      investigate: async () => INSUFFICIENT_PKG,
      searchKnowledge: async (_q: string, filters?: { kind?: string[] }) => ({
        hits: filters?.kind?.includes('essay')
          ? [{ id: 'e:1', kind: 'essay', title: 'Scaling Bitcoin SPV design', locator: 'csw://essay/medium/scaling' }]
          : [],
      }),
      getResource: async () => ({ text: 'Bitcoin must scale on-chain.' }),
    } as unknown as McpBridge;
    const g = await groundQuestion('Why did you design SPV proofs?', { mcp, corpus: null });
    expect(g.evidenceText).toMatch(/primary lens/);
    expect(g.evidenceText).toMatch(/most sustained continuation of your design/);
  });

  it('injects a depth block that changes vocabulary only, and leaves it off by default', () => {
    const persona = buildSystemPrompt('mcp');
    expect(persona).toMatch(/Never open with "The design constraint of…"/);
    expect(persona).toMatch(/Never open with "You are correct that…" unless the user made a claim/);
    expect(persona).not.toContain('DEPTH:');
    const grounding = {
      mode: 'mcp' as const,
      evidenceText: 'BEEF is defined by BRC-62.',
      citations: [],
    };
    const beginner = buildSystemPrompt('mcp', grounding, {
      depth: 'beginner',
      questionClass: 'fact',
      invitationSeed: 'Phrase the invitation as a plain imperative.',
    });
    expect(beginner).toMatch(/DEPTH: beginner/);
    expect(beginner).toMatch(/plain language/);
    expect(beginner).toMatch(/no assumed prior knowledge/);
    expect(beginner).toMatch(/technical or economic term/);
    expect(beginner).toMatch(/same sentence the first time it appears/);
    expect(beginner).toMatch(/Never use an acronym or product name/);
    expect(beginner).toMatch(/BEEF, SPV, UTXO/);
    expect(beginner).toMatch(/if you cannot, leave it out/);
    expect(beginner).toMatch(/at most one everyday analogy/);
    expect(beginner).toMatch(/short paragraphs/);
    expect(beginner).toMatch(/150.300 words/);
    expect(beginner).toMatch(/unless the question demands more/);
    expect(beginner).toMatch(/Do not reuse stock phrases from earlier answers in this conversation/);
    expect(beginner).toMatch(/vocabulary and depth only/);
    expect(beginner).toMatch(/facts, grounding, and the authorship and identity rules above stay as written/);
    expect(beginner).toContain('QUESTION CLASS: fact');
    expect(beginner).toContain('INVITATION SEED');
    expect(beginner).toContain('Phrase the invitation as a plain imperative.');
    expect(beginner).toMatch(/FOLLOW-UP INVITATION/);
    expect(beginner).toMatch(/VARY THE PHRASING/);
    expect(beginner).toMatch(/AUTHORSHIP BOUNDARY/);
    expect(beginner).toMatch(/\bIDENTITY:/);
    const evidenceBlock = beginner.indexOf('EVIDENCE (for the latest question only');
    expect(evidenceBlock).toBeGreaterThan(beginner.indexOf('DEPTH:'));
    expect(beginner).toContain('BEEF is defined by BRC-62.');
    // Depth sits after the invitation rules and does not rewrite them.
    expect(beginner.indexOf('FOLLOW-UP INVITATION')).toBeLessThan(beginner.indexOf('DEPTH:'));

    const developer = buildSystemPrompt('mcp', undefined, { depth: 'developer' });
    expect(developer).toMatch(/DEPTH: developer/);
    expect(developer).toMatch(/lead with the mechanism/);
    expect(developer).toMatch(/BRC numbers, opcodes, SDK calls and data structures from the EVIDENCE/);
    expect(developer).toMatch(/code-adjacent specifics/);
    expect(developer).toMatch(/minimal rhetoric/);
    expect(developer).toMatch(/not in the EVIDENCE/);
    expect(developer).toMatch(/field order, byte order, hash function, sibling ordering/);
    expect(developer).toMatch(/what the specification would need to define rather than guessing/);
    expect(developer).toMatch(/Do not reuse stock phrases from earlier answers in this conversation/);
    expect(developer).toMatch(/vocabulary and depth only/);
    expect(developer).toMatch(/FOLLOW-UP INVITATION/);
    expect(developer).toMatch(/AUTHORSHIP BOUNDARY/);

    const historian = buildSystemPrompt('corpus', undefined, { depth: 'historian' });
    expect(historian).toMatch(/DEPTH: historian/);
    expect(historian).toMatch(/chronological framing/);
    expect(historian).toMatch(/threads, posts and emails from the EVIDENCE/);
    expect(historian).toMatch(/who said what, and when/);
    expect(historian).toMatch(/primary record from later commentary/);
    expect(historian).toMatch(/emphasise the 2008.2011 record and the sequence of events/);
    expect(historian).toMatch(/date, thread, post or email that is not in the EVIDENCE/);
    expect(historian).toMatch(/dated primary-record items/);
    expect(historian).toMatch(/lead with the earliest relevant one and walk forward in time/);
    expect(historian).toMatch(/dated record on this point is thin rather than padding/);
    expect(historian).toMatch(/Do not reuse stock phrases from earlier answers in this conversation/);
    expect(historian).toMatch(/vocabulary and depth only/);
    expect(historian).toMatch(/authorship and identity rules above stay as written/);
    expect(historian).toMatch(/historical forum posts and e-mails/);
    expect(historian).toMatch(/FOLLOW-UP INVITATION/);
  });

  it('forbids recasting an off-topic word such as Sourdough as a Bitcoin lesson', () => {
    const none = buildSystemPrompt('none');
    expect(none).toContain('OFF-TOPIC:');
    expect(none).toContain('Do NOT draw an analogy from the off-topic subject to Bitcoin');
    expect(none).toContain('larger blocks');
    expect(none).toContain('rent-extracting intermediaries');
    expect(none).toContain('decline in one or two sentences and stop');
    expect(none).toContain('Do not answer the off-topic subject itself');
    expect(none).toMatch(/Keep an on-topic general-background answer under about 250 words/);

    const grounded = buildSystemPrompt('mcp', {
      mode: 'mcp',
      evidenceText: '[1] The block size was always a policy limit.',
      citations: [{ label: 'block size' }],
    });
    expect(grounded).toContain('OFF-TOPIC:');
    expect(grounded).toContain('not a metaphor and not a lesson');
    expect(grounded).toContain('An unrelated word or everyday subject is not a conversational message');
    expect(grounded).not.toContain('NO RECORD');
  });
});

describe('extractKeywords', () => {
  it('pulls a BRC identifier out of a conversational question', () => {
    expect(extractKeywords('What can you tell me about BRC-100s?')).toBe('BRC-100');
    expect(extractKeywords('What is BRC-100?')).toBe('BRC-100');
    expect(extractKeywords('explain BRC-62 please')).toBe('BRC-62');
  });

  it('normalises plural BRC references to the singular spec id', () => {
    expect(extractKeywords('What are BRC-100s used for?')).toBe('BRC-100');
    // A bare "BRCs" has no numeric id, so it falls through to content words.
    expect(extractKeywords('tell me about the BRCs')).toBe('BRCs');
  });

  it('keeps opcode and coined technical terms', () => {
    expect(extractKeywords('How does OP_CHECKSIG work?')).toBe('OP_CHECKSIG');
    expect(extractKeywords('What is BEEF?')).toBe('BEEF');
  });

  it('strips the conversational wrapper when no identifier is present', () => {
    const kw = extractKeywords('Was the block size always meant to be small?');
    expect(kw).toBeDefined();
    expect(kw).not.toMatch(/\b(was|the|to|be)\b/i);
    expect(kw).toContain('block');
  });

  it('returns undefined for a question with no content words', () => {
    expect(extractKeywords('what is it?')).toBeUndefined();
  });

  it('splits slash-joined acronyms and expands known ecosystem terms', () => {
    const kw = extractKeywords('Is that comparable to NAR/DAR? Please help me compare the two.');
    expect(kw).toBeDefined();
    expect(kw).toContain('NAR');
    expect(kw).toContain('DAR');
    expect(kw).toContain('Network Access Rules');
    expect(kw).toContain('Digital Asset Recovery');
  });

  it('drops comparison framing words, keeping the subject', () => {
    const kw = extractKeywords('How does the alert key compare to multisig?');
    expect(kw).toBeDefined();
    expect(kw).toContain('alert');
    expect(kw).toContain('multisig');
    expect(kw).not.toMatch(/\b(compare|comparable|comparison|help|versus|vs)\b/i);
  });
});

describe('citation relevance filter', () => {
  const CITES = [
    { label: 'a', title: 'New icon/logo', url: 'https://x/1', excerpt: 'Full size 530x529 image for scaling down to custom sizes', sourceClass: 'satoshi-primary' as const },
    { label: 'b', title: 'The myths of Bitcoin', url: 'https://x/2', excerpt: 'Bitcoin can scale to terabyte size blocks today', sourceClass: 'spec' as const },
  ];

  it('builds no filter request for fewer than two citations', () => {
    expect(buildCitationFilter('q', [CITES[0]!])).toBeUndefined();
    expect(buildCitationFilter('q', [])).toBeUndefined();
  });

  it('builds a filter request listing each candidate with its excerpt', () => {
    const req = buildCitationFilter('What is the importance of scaling?', CITES);
    expect(req).toBeDefined();
    expect(req!.userContent).toContain('What is the importance of scaling?');
    expect(req!.userContent).toContain('[1] New icon/logo');
    expect(req!.userContent).toContain('[2] The myths of Bitcoin');
    expect(req!.system).toMatch(/strict relevance filter/i);
  });

  it('parses a bare numeric list into 0-based indices', () => {
    expect(parseCitationFilter('1, 3', 5)).toEqual([0, 2]);
    expect(parseCitationFilter('2', 5)).toEqual([1]);
    expect(parseCitationFilter('2, 2, 4.', 5)).toEqual([1, 3]);
  });

  it('treats "none" as an explicit all-rejected', () => {
    expect(parseCitationFilter('none', 3)).toEqual([]);
    expect(parseCitationFilter('None of these.', 3)).toEqual([]);
  });

  it('returns undefined for prose so the caller fails open', () => {
    expect(parseCitationFilter('Sources 1 and 3 are relevant', 5)).toBeUndefined();
    expect(parseCitationFilter('', 5)).toBeUndefined();
  });

  it('drops out-of-range indices', () => {
    expect(parseCitationFilter('1, 9', 3)).toEqual([0]);
  });

  it('requires a source to offer a specific claim, not just a shared topic', () => {
    const req = buildCitationFilter('q', CITES);
    expect(req!.system).toMatch(/specific claim/i);
  });
});

describe('citation usage floor', () => {
  const GAVIN_EMAIL = {
    label: 'email',
    title: 'Re: Bitcoin and Wikileaks',
    url: 'https://x/email',
    excerpt:
      'I wish you would not keep talking about me as a mysterious shadowy figure, the press just turns that into a pirate currency angle. Maybe instead make it about the open source project and give more credit to your dev contributors; it helps motivate them.',
    sourceClass: 'satoshi-primary' as const,
  };
  const RUNAR_SPEC = {
    label: 'spec',
    title: 'runar-lang README',
    url: 'https://x/runar',
    excerpt:
      'Rúnar is a TypeScript embedded DSL for writing sCrypt-style spending contracts, with compiler targets and package installation instructions.',
    sourceClass: 'spec' as const,
  };
  const ANSWER =
    'In early 2011 I sent my final message to Gavin Andresen, asking him to stop portraying me as a mysterious shadowy figure because the press was turning it into a pirate currency angle. I urged him to give more credit to the dev contributors, then stepped back.';

  it('drops a citation whose content the answer never reflects', () => {
    const kept = filterUnusedCitations(ANSWER, [GAVIN_EMAIL, RUNAR_SPEC]);
    expect(kept.map((c) => c.label)).toEqual(['email']);
  });

  it('keeps every citation the answer draws on', () => {
    const answer =
      'The alert key let a single trusted party broadcast signed emergency warnings; Rúnar is a TypeScript embedded DSL for spending contracts.';
    const alertPost = {
      label: 'alert',
      title: 'Alert system',
      url: 'https://x/alert',
      excerpt: 'The alert key lets one trusted party broadcast signed emergency warnings to every node.',
      sourceClass: 'satoshi-primary' as const,
    };
    const kept = filterUnusedCitations(answer, [alertPost, RUNAR_SPEC]);
    expect(kept.map((c) => c.label)).toEqual(['alert', 'spec']);
  });

  it('fails open when no citation shows usage — a grounded answer drew on something', () => {
    const paraphrased = 'I departed because the project needed to stand on its own merits.';
    const kept = filterUnusedCitations(paraphrased, [GAVIN_EMAIL, RUNAR_SPEC]);
    expect(kept).toHaveLength(2);
  });

  it('returns the input unchanged for fewer than two citations or an empty answer', () => {
    expect(filterUnusedCitations(ANSWER, [GAVIN_EMAIL])).toEqual([GAVIN_EMAIL]);
    expect(filterUnusedCitations('', [GAVIN_EMAIL, RUNAR_SPEC])).toHaveLength(2);
  });

  it('treats a shared distinctive phrase as usage even when single tokens are common', () => {
    const essay = {
      label: 'essay',
      title: 'Governance essay',
      url: 'https://x/nar',
      excerpt: 'Network access rules define who may transact, under court-order mechanics.',
      sourceClass: 'later-commentary' as const,
    };
    const answer = 'Network access rules are a governance layer, not a base-protocol change.';
    const kept = filterUnusedCitations(answer, [essay, RUNAR_SPEC]);
    expect(kept.map((c) => c.label)).toEqual(['essay']);
  });

  it('does not count domain-common words as usage', () => {
    const generic = {
      label: 'generic',
      title: 'Bitcoin network overview',
      url: 'https://x/gen',
      excerpt: 'The Bitcoin network processes transactions through nodes on the blockchain.',
      sourceClass: 'historical-record' as const,
    };
    const kept = filterUnusedCitations(ANSWER, [GAVIN_EMAIL, generic]);
    expect(kept.map((c) => c.label)).toEqual(['email']);
  });

  it('matches case-insensitively', () => {
    const lower = ANSWER.toLowerCase();
    const kept = filterUnusedCitations(lower, [GAVIN_EMAIL, RUNAR_SPEC]);
    expect(kept.map((c) => c.label)).toEqual(['email']);
  });
});

describe('retrieval plan (query understanding)', () => {
  it('classifies on the original question while retrieving with the rewritten query', async () => {
    const calls = { search: 0, investigate: [] as string[] };
    const mcp = {
      connected: true,
      investigate: async (q: string) => {
        calls.investigate.push(q);
        return INSUFFICIENT_PKG;
      },
      searchKnowledge: async () => {
        calls.search += 1;
        return { hits: [] };
      },
      getResource: async () => ({ text: undefined }),
    } as unknown as McpBridge;
    // The rewritten query carries no conceptual cue word ("why"); only the original does.
    await groundQuestion(
      'Satoshi withdrew from public view disillusioned 2010 2011',
      { mcp, corpus: null },
      { originalQuestion: 'Why did you leave Bitcoin and move onto other things?' },
    );
    // The conceptual blend (searchKnowledge) ran first…
    expect(calls.search).toBeGreaterThan(0);
    // …and the investigate fallback received the rewritten query, not the raw question.
    expect(calls.investigate[0]).toBe('Satoshi withdrew from public view disillusioned 2010 2011');
  });

  it('tries the rewritten query, then variants, before concluding there is no evidence', async () => {
    const tried: string[] = [];
    // investigate returns a claim that actually engages the asked terms ("alert key"),
    // so the engagement gate admits it and the merged grounding is MCP-backed.
    const ALERT_PKG = {
      claims: [
        { text: 'The alert key broadcasts a network-wide warning.', support: ['a:1'], status: 'supports' },
      ],
      hits: [
        { id: 'a:1', kind: 'doc', title: 'Alert key', locator: 'brc://spec/alert', excerpt: 'alert key broadcast' },
      ],
      gaps: [],
      contradictions: [],
    };
    const mcp = {
      connected: true,
      investigate: async (q: string) => {
        tried.push(q);
        return q === 'alert key emergency broadcast' ? ALERT_PKG : INSUFFICIENT_PKG;
      },
    } as unknown as McpBridge;
    const g = await groundQuestion('alert system network-wide warning', { mcp, corpus: null }, {
      variants: ['alert key emergency broadcast', 'alert key safe mode RPC'],
    });
    expect(tried).toEqual(['alert system network-wide warning', 'alert key emergency broadcast']);
    expect(g.mode).toBe('mcp');
  });

  it('keeps the question-then-keywords attempt order when no plan is supplied', async () => {
    const tried: string[] = [];
    const mcp = {
      connected: true,
      investigate: async (q: string) => {
        tried.push(q);
        return INSUFFICIENT_PKG;
      },
    } as unknown as McpBridge;
    await groundQuestion('What is the frobnicate opcode?', { mcp, corpus: null });
    expect(tried).toEqual(['What is the frobnicate opcode?', 'frobnicate opcode']);
  });

  it('passes conversation context through to investigate when the plan carries it', async () => {
    const seen: { q: string; ctx?: string }[] = [];
    const mcp = {
      connected: true,
      investigate: async (q: string, ctx?: string) => {
        seen.push({ q, ctx });
        return SUFFICIENT_PKG;
      },
    } as unknown as McpBridge;
    await groundQuestion('What is BEEF?', { mcp, corpus: null }, { context: 'Tell me about SPV proofs' });
    expect(seen[0]).toEqual({ q: 'What is BEEF?', ctx: 'Tell me about SPV proofs' });
  });

  it('searches each rewrite variant and merges the hits, citing a shared URL once', async () => {
    const queries: string[] = [];
    const mcp = {
      connected: true,
      investigate: async () => INSUFFICIENT_PKG,
      searchKnowledge: async (q: string, filters?: { kind?: string[] }) => {
        queries.push(q);
        if (!filters?.kind?.includes('essay')) return { hits: [] };
        if (q.includes('withdrew')) {
          return {
            hits: [
              { id: 'e:1', kind: 'essay', title: 'The myth of forks: Satoshi withdrew', locator: 'csw://essay/medium/the-myth-of-forks-be04f8e5fe4a' },
            ],
          };
        }
        if (q.includes('departure')) {
          return {
            hits: [
              { id: 'e:2', kind: 'principle', title: 'The myth of forks: Satoshi withdrew', locator: 'education/medium--the-myth-of-forks-be04f8e5fe4a.md' },
            ],
          };
        }
        return { hits: [] };
      },
      getResource: async () => ({ text: 'I removed myself from public view, rather disillusioned.' }),
    } as unknown as McpBridge;
    const g = await groundQuestion('Why did you leave Bitcoin?', { mcp, corpus: null }, {
      variants: ['Satoshi departure 2010 2011', 'withdrew from public view disillusioned'],
    });
    // Both variants were issued to the essay tier.
    expect(queries).toContain('Satoshi departure 2010 2011');
    expect(queries).toContain('withdrew from public view disillusioned');
    // The same essay surfaced under two locators resolves to a single citation.
    const commentary = g.citations.filter((c) => c.sourceClass === 'later-commentary');
    expect(commentary).toHaveLength(1);
    expect(commentary[0]?.url).toBe('https://medium.com/@craig_10243/the-myth-of-forks-be04f8e5fe4a');
    expect(g.evidenceText).toContain('removed myself from public view');
  });

  it('interleaves per-query hits so a noisy phrasing cannot crowd out a precise variant', async () => {
    const mcp = {
      connected: true,
      investigate: async () => INSUFFICIENT_PKG,
      searchKnowledge: async (q: string, filters?: { kind?: string[] }) => {
        if (!filters?.kind?.includes('essay')) return { hits: [] };
        // The main query returns four plausible-but-off-topic essays (filling the tier cap)…
        if (q.includes('leave')) {
          return {
            hits: [1, 2, 3, 4].map((i) => ({
              id: `n:${i}`,
              kind: 'essay',
              title: `Noise withdrew essay ${i}`,
              locator: `csw://essay/medium/noise-${i}`,
            })),
          };
        }
        // …whilst the variant returns the one essay that actually answers the question.
        if (q.includes('withdrew')) {
          return {
            hits: [
              { id: 'e:1', kind: 'essay', title: 'The myth of forks: Satoshi withdrew', locator: 'csw://essay/medium/the-myth-of-forks-be04f8e5fe4a' },
            ],
          };
        }
        return { hits: [] };
      },
      getResource: async () => ({ text: 'I removed myself from public view, rather disillusioned.' }),
    } as unknown as McpBridge;
    const g = await groundQuestion('Why did you leave Bitcoin?', { mcp, corpus: null }, {
      variants: ['withdrew from public view disillusioned'],
    });
    const urls = g.citations.map((c) => c.url);
    // The variant's hit survives alongside the main query's hits — not crowded out at rank 5.
    expect(urls).toContain('https://medium.com/@craig_10243/the-myth-of-forks-be04f8e5fe4a');
    expect(urls.filter((u) => u?.includes('noise-')).length).toBeGreaterThan(0);
  });

  it('searches every kind the MCP indexes, so no section of the knowledge base is filtered out', async () => {
    const kindSets: string[][] = [];
    const mcp = {
      connected: true,
      investigate: async () => INSUFFICIENT_PKG,
      searchKnowledge: async (_q: string, filters?: { kind?: string[] }) => {
        kindSets.push(filters?.kind ?? []);
        return { hits: [] };
      },
      getResource: async () => ({ text: undefined }),
    } as unknown as McpBridge;
    await groundQuestion('Why was Bitcoin hijacked?', { mcp, corpus: null });
    const searched = new Set(kindSets.flat());
    for (const kind of [
      'brc', 'symbol', 'test', 'example', 'doc', 'essay',
      'principle', 'wiki', 'web', 'live', 'contradiction', 'capability',
    ]) {
      expect(searched).toContain(kind);
    }
    // Two tiers × two passes (keywords, then the raw-phrasing retry when all tiers miss).
    // The memoised blend must NOT fan out again after investigate also comes up empty —
    // without that guard this would be 8.
    expect(kindSets).toHaveLength(4);
  });

  it('admits corpus contradiction findings as evidence-only entries, never cited', async () => {
    const mcp = {
      connected: true,
      investigate: async () => INSUFFICIENT_PKG,
      searchKnowledge: async (_q: string, filters?: { kind?: string[] }) => {
        if (filters?.kind?.includes('contradiction')) {
          return {
            hits: [
              {
                id: 'c:1',
                kind: 'contradiction',
                title: 'Alert key retirement',
                locator: 'csw://contradictions/alert-key',
                excerpt: 'The 2010 alert key sits awkwardly with later immutability claims.',
              },
            ],
          };
        }
        return { hits: [] };
      },
      getResource: async () => ({
        text: 'Finding: the early alert key design sits awkwardly with later immutability claims.',
      }),
    } as unknown as McpBridge;
    const g = await groundQuestion('Why was the alert key retired?', { mcp, corpus: null });
    expect(g.mode).toBe('mcp');
    // The finding reaches the model as evidence…
    expect(g.evidenceText).toContain('early alert key design');
    // …but with no public URL it is never cited, and carries no [n] marker.
    expect(g.citations).toHaveLength(0);
    expect(g.evidenceText).not.toMatch(/\[\d+\]/);
  });

  it('routes comparative questions to the essay-first blend, not the claim composer', async () => {
    const calls = { search: 0, investigate: 0 };
    const mcp = {
      connected: true,
      investigate: async () => {
        calls.investigate += 1;
        return SUFFICIENT_PKG;
      },
      searchKnowledge: async (_q: string, filters?: { kind?: string[] }) => {
        calls.search += 1;
        if (filters?.kind?.includes('essay')) {
          return {
            hits: [
              {
                id: 'e:1',
                kind: 'essay',
                title: 'The Miner Is Not a Monarch: Network Access Rules (NAR)',
                locator: 'csw://essay/substack/the-miner-is-not-a-monarch',
              },
            ],
          };
        }
        return { hits: [] };
      },
      getResource: async () => ({
        text: 'Objections to Network Access Rules (NAR) and Digital Asset Recovery (DAR) rest on a category error.',
      }),
    } as unknown as McpBridge;
    const g = await groundQuestion('Is that comparable to NAR/DAR? Please help me compare the two.', {
      mcp,
      corpus: null,
    });
    // The blend answered it. investigate now runs in parallel (always-on collection),
    // but its off-topic BEEF claim shares no term with "NAR/DAR", so the engagement gate
    // excludes it and the essay is the citation that survives.
    expect(calls.search).toBeGreaterThan(0);
    expect(calls.investigate).toBeGreaterThan(0);
    expect(g.citations[0]?.url).toBe('https://singulargrit.substack.com/p/the-miner-is-not-a-monarch');
    expect(g.citations.some((c) => c.url?.includes('brc'))).toBe(false);
  });

  it('reaches the NAR/DAR essay for a bare "What is NAR/DAR?" even when investigate returns a confident BRC miss', async () => {
    // Regression for the live failure: investigate composes a "supported" claim from a
    // nearby access-control spec (BRC-190) that never mentions NAR/DAR. The engagement
    // gate must drop it so the essay that spells the terms out wins.
    const BRC190_PKG = {
      claims: [
        { text: 'BRC-190 defines access control for Metanet Rooms.', support: ['b:190'], status: 'supports' },
      ],
      hits: [
        { id: 'b:190', kind: 'brc', title: 'BRC-190', locator: 'brc://spec/190', excerpt: 'Metanet Rooms access' },
      ],
      gaps: [],
      contradictions: [],
    };
    const mcp = {
      connected: true,
      investigate: async () => BRC190_PKG,
      searchKnowledge: async (_q: string, filters?: { kind?: string[] }) => {
        if (filters?.kind?.includes('essay')) {
          return {
            hits: [
              {
                id: 'e:1',
                kind: 'essay',
                title: 'Transparency Is Not Centralisation: Network Access Rules (NAR)',
                locator: 'csw://essay/substack/transparency-is-not-centralisation',
              },
            ],
          };
        }
        return { hits: [] };
      },
      getResource: async () => ({
        text: 'Network Access Rules (NAR) and Digital Asset Recovery (DAR) are the legal architecture of blockchain governance.',
      }),
    } as unknown as McpBridge;
    const g = await groundQuestion('What is NAR/DAR?', { mcp, corpus: null });
    // The essay grounded the answer; the BRC-190 near-miss was gated out.
    expect(g.citations.some((c) => c.url === 'https://singulargrit.substack.com/p/transparency-is-not-centralisation')).toBe(true);
    expect(g.citations.some((c) => c.url?.includes('brc'))).toBe(false);
    expect(g.evidenceText).toContain('Network Access Rules');
  });

  it('routes identity questions by the original phrasing even when the rewrite drops the cue', async () => {
    const curated = new CuratedReference(
      [
        {
          id: 'd:1',
          category: 'testimony',
          title: 'A witness account',
          url: 'https://example.com/witness',
          text: 'Testimony about the authorship of the white paper.',
        },
      ],
      null,
      null,
    );
    const g = await groundQuestion(
      'departure record 2010 authorship',
      { mcp: null, corpus: null, curated },
      { originalQuestion: 'Are you really Craig Wright?' },
    );
    expect(g.mode).toBe('reference');
    expect(g.evidenceText).toContain('Testimony about the authorship');
  });
});

describe('extractCandidateIds', () => {
  it('extracts and normalises protocol identifiers in mention order', () => {
    expect(extractCandidateIds('Use BRC-100s with op_checkmultisig and BEEF. brc-62 too.')).toEqual([
      'BRC-100',
      'OP_CHECKMULTISIG',
      'BEEF',
      'BRC-62',
    ]);
  });

  it('dedupes case-insensitively and returns [] when nothing matches', () => {
    expect(extractCandidateIds('BRC-100 then brc-100 again')).toEqual(['BRC-100']);
    expect(extractCandidateIds('plain prose, no identifiers')).toEqual([]);
  });
});

describe('builder option set (second-hop retrieval)', () => {
  const WALLET_ESSAY =
    'Applications should talk to the user\u2019s wallet through BRC-100 rather than managing keys themselves, and verify with SPV proofs.';
  const BRC100_BODY =
    'BRC-100 is the wallet-to-application interface: applications request signatures, payments and identity from the user\u2019s wallet.';

  /**
   * Builder MCP stub: the essay tier names BRC-100; the first-hop tech tier finds
   * nothing (the long AND-first hint query realistically matches nothing); only the
   * second hop queried with the extracted id "BRC-100" returns the spec hit.
   */
  function builderMcp(calls?: string[]): McpBridge {
    const bodies: Record<string, string> = {
      'csw://essay/medium/wallets': WALLET_ESSAY,
      'bsv-blockchain/BRCs/wallet/0100.md': BRC100_BODY,
    };
    return {
      connected: true,
      investigate: async () => INSUFFICIENT_PKG,
      searchKnowledge: async (q: string, filters?: { kind?: string[] }) => {
        calls?.push(q);
        const kinds = filters?.kind ?? [];
        if (q === 'BRC-100' && (kinds.includes('brc') || kinds.includes('doc'))) {
          return {
            hits: [{ id: 'b:100', kind: 'brc', title: 'BRC-100', locator: 'bsv-blockchain/BRCs/wallet/0100.md' }],
          };
        }
        if (kinds.includes('essay')) {
          return {
            hits: [{ id: 'e:1', kind: 'essay', title: 'Walletless applications to build SPV proofs at scale', locator: 'csw://essay/medium/wallets' }],
          };
        }
        return { hits: [] };
      },
      getResource: async (uri: string) => ({ text: bodies[uri] }),
    } as unknown as McpBridge;
  }

  it('retrieves the specification for a primitive the commentary names (second hop)', async () => {
    const calls: string[] = [];
    const g = await groundQuestion('How do I build a payment app?', { mcp: builderMcp(calls), corpus: null });
    expect(g.mode).toBe('mcp');
    // The second hop queried the extracted identifier…
    expect(calls).toContain('BRC-100');
    // …and its spec landed in a dedicated options section, citable as usual.
    expect(g.evidenceText).toContain('IMPLEMENTATION OPTIONS');
    expect(g.evidenceText).toContain('wallet-to-application interface');
    expect(g.citations.some((c) => c.url === 'https://github.com/bsv-blockchain/BRCs/blob/master/wallet/0100.md')).toBe(true);
  });

  it('orders the option set ahead of the commentary for builder questions', async () => {
    const g = await groundQuestion('How do I build a payment app?', { mcp: builderMcp(), corpus: null });
    expect(g.evidenceText).toContain('IMPLEMENTATION OPTIONS');
    expect(g.evidenceText).toContain('DECISION CRITERIA');
    expect(g.evidenceText.indexOf('IMPLEMENTATION OPTIONS')).toBeLessThan(
      g.evidenceText.indexOf('DECISION CRITERIA'),
    );
    // The essay-first framing is for conceptual questions, not builders.
    expect(g.evidenceText).not.toContain('LATER COMMENTARY');
  });

  it('appends BRC-79 to the tech hint only for market builds', async () => {
    const paymentCalls: string[] = [];
    await groundQuestion('How do I build a payment app?', { mcp: builderMcp(paymentCalls), corpus: null });
    expect(paymentCalls.some((q) => q.includes('BRC-79'))).toBe(false);

    const marketCalls: string[] = [];
    await groundQuestion(
      'What is the best architecture for building a decentralised trading platform on Bitcoin?',
      { mcp: builderMcp(marketCalls), corpus: null },
    );
    expect(marketCalls.some((q) => q.includes('BRC-79'))).toBe(true);
  });

  it('appends BRC-138 for login and BRC-121 for a paid API', async () => {
    const loginCalls: string[] = [];
    await groundQuestion(
      'How do I add login to my Bitcoin app so the server knows which wallet is calling?',
      { mcp: builderMcp(loginCalls), corpus: null },
    );
    expect(loginCalls.some((q) => q.includes('BRC-138'))).toBe(true);

    const paidCalls: string[] = [];
    await groundQuestion('How do I build a paid API that charges a micropayment per request?', {
      mcp: builderMcp(paidCalls),
      corpus: null,
    });
    expect(paidCalls.some((q) => q.includes('BRC-121'))).toBe(true);
    expect(paidCalls.some((q) => q.includes('BRC-31'))).toBe(false);
  });

  it('never fires for non-builder questions', async () => {
    const calls: string[] = [];
    const g = await groundQuestion('Why did you design SPV proofs?', { mcp: builderMcp(calls), corpus: null });
    expect(g.mode).toBe('mcp');
    expect(g.evidenceText).not.toContain('IMPLEMENTATION OPTIONS');
    // No second-hop query was issued for the identifier the essay named.
    expect(calls).not.toContain('BRC-100');
  });

  it('prepends the implementation record for builder questions so it survives truncation', async () => {
    const curated = new CuratedReference([], null, {
      evidenceText: 'IMPLEMENTATION STACK — BSV-only test record.',
      citations: [{ label: 'BRC-100', url: 'https://github.com/bsv-blockchain/BRCs/blob/master/wallet/0100.md' }],
    });
    const g = await groundQuestion('How do I build a payment app?', { mcp: builderMcp(), corpus: null, curated });
    expect(g.evidenceText.startsWith('IMPLEMENTATION STACK')).toBe(true);
    // The record's citations ride along, after the retrieved ones.
    expect(g.citations.some((c) => c.url?.includes('0100.md'))).toBe(true);
  });

  it('still appends the demonstrated-capacity record to scaling answers (unchanged)', async () => {
    const curated = new CuratedReference(
      [],
      { evidenceText: 'DEMONSTRATED CAPACITY — 1M TPS sustained.', citations: [] },
      null,
    );
    const g = await groundQuestion('Can Bitcoin scale to a million TPS?', { mcp: builderMcp(), corpus: null, curated });
    expect(g.evidenceText).toContain('DEMONSTRATED CAPACITY');
    expect(g.evidenceText.indexOf('DEMONSTRATED CAPACITY')).toBeGreaterThan(0);
  });
});

describe('options-with-a-verdict persona rule', () => {
  it('instructs a firm recommendation with conditional alternatives', () => {
    const sys = buildSystemPrompt('mcp');
    expect(sys).toMatch(/OPTIONS WITH A VERDICT/);
    expect(sys).toMatch(/land on one firm recommendation/);
    expect(sys).toMatch(/never to dodge the verdict/);
  });
});

describe('shouldDiversifyQuestion', () => {
  it('is on for broad and conceptual questions, and off for protocol-fact and builder questions', () => {
    expect(shouldDiversifyQuestion('What is Bitcoin?')).toBe(true);
    expect(shouldDiversifyQuestion('Why was Bitcoin hijacked?')).toBe(true);
    expect(shouldDiversifyQuestion('What is BRC-100?')).toBe(false);
    expect(shouldDiversifyQuestion('What is the frobnicate opcode?')).toBe(false);
    expect(shouldDiversifyQuestion('How do I build a payment app?')).toBe(false);
    expect(shouldDiversifyQuestion('What is NAR/DAR?')).toBe(false);
  });
});

describe('broad-question evidence packing', () => {
  const collapsed = (fields: string, prose: string) =>
    `--- ${fields} --- # Placeholder — core principles ${prose}`;

  function hit(partial: {
    id: string;
    kind: string;
    title: string;
    locator: string;
    prose: string;
    themes: string;
    date?: string;
  }) {
    const date = partial.date ? ` date: ${partial.date}` : '';
    return {
      id: partial.id,
      kind: partial.kind,
      title: partial.title,
      locator: partial.locator,
      excerpt: collapsed(
        `title: ${partial.title}${date} era: medium slug: ${partial.locator.split('/').pop()?.replace(/\.md$/, '')} themes: [${partial.themes}] source: summaries-medium/${partial.id}.md`,
        partial.prose,
      ),
    };
  }

  const TAX_INCOME = 'Income received in bitcoin is taxed when it is received.';
  const TAX_CAPITAL = 'Capital gains arise when bitcoin is sold.';
  const TAX_VAT = 'VAT treatment of bitcoin payments differs from income tax.';
  const CASH = 'Bitcoin is peer-to-peer electronic cash with no trusted issuer.';
  const LEDGER = 'Bitcoin is a commodity ledger whose rules live in the protocol.';
  const SUPPLY = 'The supply is capped at twenty-one million coins.';
  const SCRIPT = 'Script decides whether a coin may be spent.';

  const ESSAY_HITS = [
    hit({
      id: 'principle:medium:tax-and-bitcoin-income',
      kind: 'principle',
      title: 'Tax and Bitcoin — income',
      locator: 'education/medium--tax-and-bitcoin-income.md',
      themes: 'tax, law',
      date: '2020-01-01',
      prose: TAX_INCOME,
    }),
    hit({
      id: 'essay:medium:tax-and-bitcoin-income',
      kind: 'essay',
      title: 'Tax and Bitcoin — income',
      locator: 'csw://essay/medium/tax-and-bitcoin-income',
      themes: 'tax',
      date: '2020-01-01',
      prose: `${TAX_INCOME} Mining rewards follow the same rule.`,
    }),
    hit({
      id: 'principle:medium:tax-and-bitcoin-capital',
      kind: 'principle',
      title: 'Tax and Bitcoin — capital gains',
      locator: 'education/medium--tax-and-bitcoin-capital.md',
      themes: 'tax',
      date: '2020-02-01',
      prose: TAX_CAPITAL,
    }),
    hit({
      id: 'essay:medium:taxing-bitcoin-vat',
      kind: 'essay',
      title: 'Taxing Bitcoin — VAT',
      locator: 'csw://essay/medium/taxing-bitcoin-vat',
      themes: 'tax',
      date: '2020-03-01',
      prose: TAX_VAT,
    }),
    hit({
      id: 'principle:medium:what-is-bitcoin-aaa',
      kind: 'principle',
      title: 'What is Bitcoin',
      locator: 'education/medium--what-is-bitcoin-aaa.md',
      themes: 'money',
      date: '2018-06-01',
      prose: CASH,
    }),
    hit({
      id: 'essay:medium:what-is-bitcoin-aaa',
      kind: 'essay',
      title: 'What is Bitcoin',
      locator: 'csw://essay/medium/what-is-bitcoin-aaa',
      themes: 'money',
      date: '2018-06-01',
      prose: CASH,
    }),
    hit({
      id: 'essay:medium:what-is-bitcoin-bbb',
      kind: 'essay',
      title: 'What is Bitcoin',
      locator: 'csw://essay/medium/what-is-bitcoin-bbb',
      themes: 'design',
      date: '2024-02-02',
      prose: LEDGER,
    }),
    hit({
      id: 'principle:medium:twenty-one-million',
      kind: 'principle',
      title: 'The 21 million',
      locator: 'education/medium--twenty-one-million.md',
      themes: 'supply',
      date: '2019-01-01',
      prose: SUPPLY,
    }),
    hit({
      id: 'principle:medium:script-academy',
      kind: 'principle',
      title: 'Script and Bitcoin transactions',
      locator: 'education/medium--script-academy.md',
      themes: 'script',
      date: '2019-05-01',
      prose: SCRIPT,
    }),
  ];

  function broadMcp(opts?: { failLocator?: string; hangLocator?: string }) {
    const bodies: Record<string, string> = {};
    for (const row of ESSAY_HITS) {
      const filler = 'The record states the rule and then stops. '.repeat(12);
      bodies[row.locator] =
        `---\ntitle: ${row.title}\nera: medium\nthemes: [x]\n---\n\n# ${row.title} — core principles\n\n${filler}TAIL ${row.id}.`;
    }
    return {
      connected: true,
      investigate: async () => INSUFFICIENT_PKG,
      searchKnowledge: async (_q: string, filters?: { kind?: string[] }) => {
        if (filters?.kind?.includes('essay')) return { hits: ESSAY_HITS };
        if (filters?.kind?.includes('brc') || filters?.kind?.includes('doc')) {
          return {
            hits: [
              {
                id: 'symbol:go-sdk:op',
                kind: 'doc',
                title: 'OP codes, tax and how to build',
                locator: 'repo://go-sdk/docs/concepts/OP.md',
                excerpt: 'Opcode reference for the Go SDK.',
              },
            ],
          };
        }
        return { hits: [] };
      },
      getResource: async (uri: string) => {
        if (opts?.failLocator && uri === opts.failLocator) throw new Error('resource down');
        if (opts?.hangLocator && uri === opts.hangLocator) return new Promise(() => undefined);
        return { text: bodies[uri] };
      },
    } as unknown as McpBridge;
  }

  it('strips front matter from an investigate excerpt and keeps the parsed date', async () => {
    const g = await groundQuestion('What is Bitcoin?', {
      mcp: fakeMcp({
        claims: [{ text: 'Bitcoin is electronic cash.', support: ['p:1'], status: 'supports' }],
        hits: [
          hit({
            id: 'principle:medium:what-is-bitcoin-aaa',
            kind: 'principle',
            title: 'What is Bitcoin',
            locator: 'education/medium--what-is-bitcoin-aaa.md',
            themes: 'money',
            date: '2018-06-01',
            prose: CASH,
          }),
        ],
        gaps: [],
        contradictions: [],
      }),
      corpus: null,
    });
    expect(g.evidenceText).toContain(CASH);
    expect(g.evidenceText).toContain('(2018-06-01)');
    expect(g.evidenceText).not.toContain('themes:');
    expect(g.evidenceText).not.toContain('core principles');
    expect(g.citations[0]?.date).toBe('2018-06-01');
  });

  it('leads a broad "What is Bitcoin?" block with the seeded angle and drops the tax run', async () => {
    const g = await groundQuestion('What is Bitcoin?', { mcp: broadMcp(), corpus: null }, { rng: () => 0.99 });
    expect(g.mode).toBe('mcp');
    expect(g.leadAngle).toMatch(/supply/i);
    expect(g.leadAngle).toMatch(/21 million/i);
    expect(g.evidenceText).not.toContain('themes:');
    expect(g.evidenceText).not.toContain('core principles');
    expect(g.evidenceText).toContain('TAIL principle:medium:twenty-one-million');
    expect(g.evidenceText).toContain(TAX_INCOME);
    expect(g.evidenceText).toContain('Mining rewards follow the same rule.');
    expect(g.evidenceText).not.toContain(TAX_VAT);
    expect(g.evidenceText).not.toContain(TAX_CAPITAL);
    expect(g.evidenceText).not.toContain(SCRIPT);
    expect(g.evidenceText.indexOf('TAIL principle:medium:twenty-one-million')).toBeLessThan(
      g.evidenceText.indexOf(TAX_INCOME),
    );
    const income = g.citations.filter((c) => c.url?.includes('tax-and-bitcoin-income'));
    expect(income).toHaveLength(1);
    expect(income[0]?.date).toBe('2020-01-01');
    const what = g.citations.filter((c) => c.title === 'What is Bitcoin');
    expect(what.map((c) => c.date).sort()).toEqual(['2018-06-01', '2024-02-02']);

    const prompt = buildSystemPrompt('mcp', g, { leadAngle: g.leadAngle, depth: 'beginner' });
    expect(prompt).toContain(`LEAD ANGLE: Open from this angle — ${g.leadAngle} — and treat the other evidence as supporting. Do not survey every source.`);
    expect(prompt).toMatch(/DEPTH: beginner/);
    expect(prompt).toMatch(/FOLLOW-UP INVITATION/);
    expect(prompt).toMatch(/AUTHORSHIP BOUNDARY/);
    expect(prompt.indexOf('LEAD ANGLE:')).toBeGreaterThan(prompt.indexOf('DEPTH:'));
    expect(prompt.indexOf('LEAD ANGLE:')).toBeLessThan(prompt.indexOf('EVIDENCE (for the latest question only'));
  });

  it('keeps protocol-fact and builder questions in rank order', async () => {
    const fact = await groundQuestion('What is BRC-100?', { mcp: broadMcp(), corpus: null }, { rng: () => 0.99 });
    expect(fact.leadAngle).toBeUndefined();
    expect(fact.evidenceText).toContain(TAX_VAT);
    expect(fact.evidenceText.indexOf(TAX_INCOME)).toBeLessThan(fact.evidenceText.indexOf(TAX_VAT));
    expect(fact.evidenceText).not.toContain('TAIL principle:medium:twenty-one-million');

    const builder = await groundQuestion(
      'How do I build a tax payment app?',
      { mcp: broadMcp(), corpus: null },
      { rng: () => 0.99 },
    );
    expect(builder.leadAngle).toBeUndefined();
    expect(builder.evidenceText).toContain('IMPLEMENTATION OPTIONS');
    expect(builder.evidenceText.indexOf(TAX_INCOME)).toBeLessThan(builder.evidenceText.indexOf(TAX_VAT));
    expect(builder.evidenceText).not.toContain('TAIL principle:medium:twenty-one-million');
  });

  it('fails open to the stripped excerpt when the fuller fetch throws', async () => {
    const g = await groundQuestion(
      'What is Bitcoin?',
      { mcp: broadMcp({ failLocator: 'education/medium--twenty-one-million.md' }), corpus: null },
      { rng: () => 0.99 },
    );
    expect(g.evidenceText).toContain(SUPPLY);
    expect(g.evidenceText).not.toContain('TAIL principle:medium:twenty-one-million');
    expect(g.evidenceText).not.toContain('themes:');
  });
});

describe('style seeds by question shape and depth', () => {
  const MERKLE = 'How does a Merkle branch show that a transaction was included in a block?';
  const GETS_RIGHT = 'Lead with what the question gets right, then correct what it compresses.';
  const DESIGN = 'Open by restating the design constraint the question implies, then answer.';
  const NEW_SEEDS = [
    'Open with the single sentence that answers the question outright, then unpack it.',
    'Open with the smallest concrete example (a two-transaction block), then generalise.',
    'Open with what would break if the mechanism were absent, then show how it works.',
    'Open with the quantity being proven (what is being shown, to whom), then how.',
    'Open with the one thing people most often get wrong about it, then the mechanism.',
  ];

  function sweep(question: string, depth?: 'beginner' | 'developer' | 'historian'): string[] {
    const seen = new Set<string>();
    for (let i = 0; i < 24; i++) seen.add(pickStyleSeed(question, depth, () => i / 24));
    return [...seen];
  }

  it('keeps a usable seed when called with no arguments', () => {
    expect(pickStyleSeed().length).toBeGreaterThan(20);
  });

  it('withholds the claim opener and the design-constraint opener from how/why/what-is questions', () => {
    for (const depth of [undefined, 'beginner', 'developer', 'historian'] as const) {
      const seeds = sweep(MERKLE, depth);
      expect(seeds).not.toContain(GETS_RIGHT);
      expect(seeds).not.toContain(DESIGN);
      expect(sweep('Why did you design SPV proofs?', depth)).not.toContain(GETS_RIGHT);
      expect(sweep('What is a Merkle branch?', depth)).not.toContain(DESIGN);
    }
    const union = [
      ...sweep(MERKLE),
      ...sweep(MERKLE, 'beginner'),
      ...sweep(MERKLE, 'developer'),
      ...sweep(MERKLE, 'historian'),
    ];
    for (const seed of NEW_SEEDS) expect(union).toContain(seed);
  });

  it('reserves the claim opener for yes/no and loaded questions, and keeps the design-constraint opener rare', () => {
    expect(sweep('Was Bitcoin hijacked?')).toContain(GETS_RIGHT);
    expect(sweep('Why was Bitcoin hijacked?')).toContain(GETS_RIGHT);
    expect(sweep('Did Satoshi mean to cap the block size?')).toContain(GETS_RIGHT);
    expect(sweep('Tell me something about blocks')).toContain(DESIGN);
    expect(sweep('Tell me something about blocks', 'developer')).not.toContain(DESIGN);
    expect(sweep('Tell me something about blocks', 'beginner')).not.toContain(DESIGN);
    expect(sweep('Tell me something about blocks', 'historian')).not.toContain(DESIGN);
  });

  it('gives each depth a different mechanism sub-pool, and standard and developer never share one', () => {
    const depths = [undefined, 'beginner', 'developer', 'historian'] as const;
    const pools = depths.map((depth) => sweep(MERKLE, depth).sort().join('|'));
    expect(new Set(pools).size).toBe(4);
    const standard = sweep(MERKLE);
    const developer = sweep(MERKLE, 'developer');
    expect(standard.filter((seed) => developer.includes(seed))).toEqual([]);
    for (let i = 0; i < 12; i++) {
      const rng = () => i / 12;
      expect(pickStyleSeed(MERKLE, undefined, rng)).not.toBe(pickStyleSeed(MERKLE, 'developer', rng));
    }
  });
});

describe('depth-aware retrieval for a Merkle-branch question', () => {
  const MERKLE = 'How does a Merkle branch show that a transaction was included in a block?';
  const head =
    'Byte order is little-endian. Hash function is double SHA-256. Sibling ordering places the sibling on the left when the bit is set. ';
  const LONG_SPEC = `${head}${'abcd '.repeat(260)}BUDGET_MARK`;

  const essays = [1, 2, 3, 4].map((n) => ({
    id: `e:${n}`,
    kind: 'essay',
    title: `Merkle design constraint essay ${n}`,
    locator: `csw://essay/medium/merkle-essay-${n}`,
    excerpt: `Essay prose ${n} about simplified payment verification and a design constraint.`,
  }));

  const specs = [
    {
      id: 'ex:1',
      kind: 'example',
      title: 'Merkle example walkthrough',
      locator: 'bsv-blockchain/go-sdk/examples/merkle.ts:1',
      excerpt: 'An example that walks a merkle branch without field layout.',
    },
    {
      id: 't:1',
      kind: 'test',
      title: 'Merkle test vector',
      locator: 'bsv-blockchain/go-sdk/test/merkle_test.go:1',
      excerpt: 'A test vector for a merkle branch.',
    },
    {
      id: 'b:62',
      kind: 'brc',
      title: 'BRC-62 Merkle proof',
      locator: 'bsv-blockchain/BRCs/transactions/0062.md',
      excerpt: 'Short excerpt: BEEF carries a merkle branch.',
    },
    {
      id: 'd:1',
      kind: 'doc',
      title: 'Script Merkle opcode',
      locator: 'repo://go-sdk/docs/concepts/merkle.md',
      excerpt: 'Opcode notes for a merkle branch.',
    },
    {
      id: 's:1',
      kind: 'symbol',
      title: 'SDK merkle branch',
      locator: 'bsv-blockchain/go-sdk/transaction/merkle.go:20',
      excerpt: 'Symbol docs for a merkle branch.',
    },
  ];

  function merkleMcp(): McpBridge {
    const bodies: Record<string, string> = {
      'bsv-blockchain/BRCs/transactions/0062.md': LONG_SPEC,
      'repo://go-sdk/docs/concepts/merkle.md': 'Script doc: the merkle branch is a list of sibling hashes.',
      'bsv-blockchain/go-sdk/transaction/merkle.go:20': 'SDK: verifyMerkleBranch checks sibling ordering.',
      'bsv-blockchain/go-sdk/examples/merkle.ts:1': 'Example prose without byte order.',
      'bsv-blockchain/go-sdk/test/merkle_test.go:1': 'Test prose without byte order.',
    };
    for (const essay of essays) bodies[essay.locator] = essay.excerpt ?? '';
    return {
      connected: true,
      investigate: async () => ({ claims: [], hits: [], gaps: [], contradictions: [] }),
      searchKnowledge: async (_q: string, filters?: { kind?: string[] }) => {
        const kinds = filters?.kind ?? [];
        if (kinds.includes('essay')) return { hits: essays };
        if (kinds.includes('brc') || kinds.includes('doc')) return { hits: specs };
        return { hits: [] };
      },
      getResource: async (uri: string) => ({ text: bodies[uri] }),
    } as unknown as McpBridge;
  }

  const base = 'A Merkle branch shows that a transaction was included in a block. ';
  const merkleDocs: CorpusDoc[] = [
    {
      id: 'wp',
      kind: 'post',
      title: 'Merkle branch in the white paper',
      date: '2008-10-31',
      url: 'https://satoshi.nakamotoinstitute.org/bitcoin-whitepaper/',
      text:
        base +
        'Transactions are hashed in a Merkle tree, with only the root included in the block hash. Obtain the Merkle branch linking the transaction to the block it is timestamped in.',
    },
    {
      id: 'em',
      kind: 'email',
      title: 'Re: Merkle branch',
      date: '2009-01-09',
      url: 'https://satoshi.nakamotoinstitute.org/emails/cryptography/merkle/',
      text: base + 'The header stores the Merkle root that the branch proves against.',
    },
    {
      id: 'fo',
      kind: 'post',
      title: 'Merkle branch and the header',
      date: '2010-07-14',
      url: 'https://satoshi.nakamotoinstitute.org/posts/bitcointalk/merkle/',
      text: base + 'Only the Merkle root is included in the block header.',
    },
  ];

  it('does not change fact classification', () => {
    expect(questionClass(MERKLE)).toBe('fact');
    expect(shouldDiversifyQuestion(MERKLE)).toBe(false);
    expect(questionClass('How do I build a payment app?')).toBe('fact');
  });

  it('keeps beginner identical to standard, prefers spec at developer depth, and merges dated primaries for historian', async () => {
    const deps = { mcp: merkleMcp(), corpus: new SatoshiCorpus(merkleDocs) };
    const standard = await groundQuestion(MERKLE, deps);
    const beginner = await groundQuestion(MERKLE, deps, { depth: 'beginner' });
    const developer = await groundQuestion(MERKLE, deps, { depth: 'developer' });
    const historian = await groundQuestion(MERKLE, deps, { depth: 'historian' });

    expect(beginner.evidenceText).toBe(standard.evidenceText);
    expect(beginner.citations).toEqual(standard.citations);
    expect(standard.mode).toBe('mcp');
    expect(standard.evidenceText.indexOf('TECHNICAL SPECIFICATION')).toBeLessThan(
      standard.evidenceText.indexOf('LATER COMMENTARY'),
    );
    expect(standard.evidenceText).toContain('Merkle design constraint essay 1');
    expect(standard.evidenceText).not.toContain('Merkle design constraint essay 4');
    expect(standard.evidenceText).not.toContain('Merkle test vector');
    expect(standard.evidenceText).toContain('BRC-62');
    expect(standard.evidenceText).not.toContain('BUDGET_MARK');
    expect(standard.evidenceText).not.toContain('2008-10-31');
    expect(standard.citations.filter((citation) => citation.sourceClass === 'satoshi-primary')).toHaveLength(1);
    expect(standard.citations.filter((citation) => citation.sourceClass === 'spec')).toHaveLength(3);
    expect(standard.citations.filter((citation) => citation.sourceClass === 'later-commentary')).toHaveLength(1);

    expect(developer.evidenceText.indexOf('TECHNICAL SPECIFICATION')).toBeLessThan(
      developer.evidenceText.indexOf('LATER COMMENTARY'),
    );
    expect(developer.evidenceText).toContain('BUDGET_MARK');
    expect(developer.evidenceText).toContain('double SHA-256');
    expect(developer.evidenceText).toContain('BRC-62');
    expect(developer.evidenceText).not.toContain('Merkle design constraint essay 4');
    expect(developer.evidenceText).not.toContain('Merkle test vector');
    expect(developer.citations.filter((citation) => citation.sourceClass === 'spec')).toHaveLength(4);
    expect(developer.citations.filter((citation) => citation.sourceClass === 'later-commentary').length).toBeLessThan(
      standard.citations.filter((citation) => citation.sourceClass === 'later-commentary').length,
    );
    expect(developer.citations.filter((citation) => citation.sourceClass === 'spec').length).toBeGreaterThan(
      standard.citations.filter((citation) => citation.sourceClass === 'spec').length,
    );

    expect(historian.mode).toBe('mcp');
    expect(historian.evidenceText.indexOf('PRIMARY SOURCES')).toBeLessThan(historian.evidenceText.indexOf('LATER COMMENTARY'));
    const dates = ['2008-10-31', '2009-01-09', '2010-07-14'];
    const positions = dates.map((date) => historian.evidenceText.indexOf(date));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions[0]).toBeLessThan(positions[1]!);
    expect(positions[1]).toBeLessThan(positions[2]!);
    expect(historian.evidenceText).toContain('timestamped');
    const primaries = historian.citations.filter((citation) => citation.sourceClass === 'satoshi-primary');
    expect(primaries.map((citation) => citation.date)).toEqual(dates);
    expect(historian.evidenceText).toContain('Merkle design constraint essay 1');
  });

  it('merges corpus primaries into a sufficient protocol-fact answer when search is unavailable', async () => {
    const g = await groundQuestion(
      MERKLE,
      {
        mcp: fakeMcp({
          claims: [
            {
              text: 'BRC-62 defines how a Merkle branch links a transaction to the block it was included in.',
              support: ['brc:62'],
              status: 'supports',
            },
          ],
          hits: [
            {
              id: 'brc:62',
              kind: 'brc',
              title: 'BRC-62 Merkle branch',
              locator: 'brc://spec/62',
              excerpt: 'A Merkle branch links the transaction to the block.',
            },
          ],
          gaps: [],
          contradictions: [],
        }),
        corpus: new SatoshiCorpus(merkleDocs),
      },
      { depth: 'historian' },
    );
    expect(g.mode).toBe('mcp');
    expect(g.evidenceText).toContain('BRC-62');
    expect(g.evidenceText.indexOf('2008-10-31')).toBeLessThan(g.evidenceText.indexOf('BRC-62'));
    expect(g.citations.filter((citation) => citation.sourceClass === 'satoshi-primary')).toHaveLength(3);
  });

  it('drops undated corpus rows from a historian answer', async () => {
    const dated: CorpusDoc = {
      id: 'dated',
      kind: 'post',
      title: 'Merkle branch dated note',
      date: '2008-11-14',
      url: 'https://satoshi.nakamotoinstitute.org/posts/dated-merkle/',
      text: 'A Merkle branch shows that a transaction was included in a block. The Merkle root sits in the header.',
    };
    const undated: CorpusDoc = {
      id: 'undated',
      kind: 'post',
      title: 'Merkle branch undated note',
      date: '',
      url: 'https://satoshi.nakamotoinstitute.org/posts/undated-merkle/',
      text: 'A Merkle branch shows that a transaction was included in a block. The Merkle root sits in the header.',
    };
    const g = await groundQuestion(MERKLE, {
      mcp: fakeMcp(INSUFFICIENT_PKG),
      corpus: new SatoshiCorpus([undated, dated]),
    }, { depth: 'historian' });
    expect(g.evidenceText).toContain('Merkle branch dated note');
    expect(g.evidenceText).toContain('2008-11-14');
    expect(g.evidenceText).not.toContain('undated note');
    expect(g.citations.every((citation) => citation.date)).toBe(true);
  });

  it('still answers a builder question as an option set when depth is developer', async () => {
    const mcp = {
      connected: true,
      investigate: async () => INSUFFICIENT_PKG,
      searchKnowledge: async (q: string, filters?: { kind?: string[] }) => {
        const kinds = filters?.kind ?? [];
        if (q === 'BRC-100' && (kinds.includes('brc') || kinds.includes('doc'))) {
          return {
            hits: [{ id: 'b:100', kind: 'brc', title: 'BRC-100', locator: 'bsv-blockchain/BRCs/wallet/0100.md' }],
          };
        }
        if (kinds.includes('essay')) {
          return {
            hits: [
              {
                id: 'e:1',
                kind: 'essay',
                title: 'Walletless applications to build SPV proofs at scale',
                locator: 'csw://essay/medium/wallets',
                excerpt: 'Applications should talk to the wallet through BRC-100.',
              },
            ],
          };
        }
        return { hits: [] };
      },
      getResource: async (uri: string) => ({
        text:
          uri === 'bsv-blockchain/BRCs/wallet/0100.md'
            ? 'BRC-100 is the wallet-to-application interface.'
            : 'Applications should talk to the wallet through BRC-100.',
      }),
    } as unknown as McpBridge;
    const g = await groundQuestion('How do I build a payment app?', { mcp, corpus: null }, { depth: 'developer' });
    expect(questionClass('How do I build a payment app?')).toBe('fact');
    expect(g.evidenceText).toContain('IMPLEMENTATION OPTIONS');
    expect(g.evidenceText).toContain('DECISION CRITERIA');
    expect(g.evidenceText).not.toContain('BUDGET_MARK');
  });
});

describe('citation relevance and reserved slots', () => {
  it('falls closed to mode none when every public title misses the question', async () => {
    const mcp = {
      connected: true,
      investigate: async () => INSUFFICIENT_PKG,
      searchKnowledge: async (_q: string, filters?: { kind?: string[] }) => {
        if (!filters?.kind?.includes('essay')) return { hits: [] };
        return {
          hits: [
            { id: 'e:1', kind: 'essay', title: 'The 21 million coin supply', locator: 'csw://essay/medium/supply' },
            { id: 'e:2', kind: 'essay', title: 'Scaling Bitcoin on chain', locator: 'csw://essay/medium/scaling' },
          ],
        };
      },
      getResource: async () => ({ text: 'A long essay about something else entirely.' }),
    } as unknown as McpBridge;
    const g = await groundQuestion('Who invented the telephone in France?', { mcp, corpus: null });
    expect(g.mode).toBe('none');
    expect(g.citations).toEqual([]);
    expect(g.evidenceText).toBe('');
  });

  it('does not keep an investigate hit whose body mentions the subject and whose title does not', async () => {
    const g = await groundQuestion('Who invented the telephone?', {
      mcp: fakeMcp({
        claims: [
          {
            text: 'International telephone numbers use a different normalisation rule.',
            support: ['b:189'],
            status: 'supports',
          },
        ],
        hits: [
          {
            id: 'b:189',
            kind: 'brc',
            title: 'Identity, Certificates, Discovery, and Personal Trust',
            locator: 'bsv-blockchain/BRCs/wallet/0189.md',
            excerpt: 'International telephone numbers must not be stripped.',
          },
        ],
        gaps: [],
        contradictions: [],
      }),
      corpus: null,
    });
    expect(g.mode).toBe('none');
    expect(g.citations).toEqual([]);
    expect(g.evidenceText).toBe('');
  });

  it('keeps an on-topic internal card and does not backfill the spec slot with an unrelated BRC', async () => {
    const mcp = {
      connected: true,
      investigate: async () => INSUFFICIENT_PKG,
      searchKnowledge: async (_q: string, filters?: { kind?: string[] }) => {
        if (filters?.kind?.includes('brc') || filters?.kind?.includes('doc')) {
          return {
            hits: [
              {
                id: 'analysis:bitcoin-scaling-history',
                kind: 'doc',
                title: "Bitcoin's 2014–2017 direction change",
                locator: 'analysis://bitcoin-scaling-history',
                excerpt: 'How Bitcoin was hijacked from peer-to-peer electronic cash.',
              },
              {
                id: 'b:45',
                kind: 'brc',
                title: 'BRC-45 overlay catalogue',
                locator: 'bsv-blockchain/BRCs/overlay/0045.md',
                excerpt: 'An overlay index with no bearing on the question.',
              },
            ],
          };
        }
        return { hits: [] };
      },
      getResource: async () => ({ text: 'The documented record of how Bitcoin was hijacked.' }),
    } as unknown as McpBridge;
    const g = await groundQuestion('Why was Bitcoin hijacked?', { mcp, corpus: null });
    expect(g.mode).toBe('mcp');
    expect(g.evidenceText).toContain('how Bitcoin was hijacked');
    expect(g.citations.some((citation) => citation.url?.includes('0045.md'))).toBe(false);
    expect(g.citations).toHaveLength(0);
  });

  it('leads with the on-subject collector when search and investigate disagree', async () => {
    const mcp = {
      connected: true,
      investigate: async () => ({
        claims: [{ text: 'BRC-62 defines the background evaluation format.', support: ['b:62'], status: 'supports' }],
        hits: [
          {
            id: 'b:62',
            kind: 'brc',
            title: 'BRC-62 background evaluation',
            locator: 'bsv-blockchain/BRCs/transactions/0062.md',
            excerpt: 'BRC-62 defines BEEF.',
          },
        ],
        gaps: [],
        contradictions: [],
      }),
      searchKnowledge: async (_q: string, filters?: { kind?: string[] }) => {
        if (!(filters?.kind?.includes('brc') || filters?.kind?.includes('doc'))) return { hits: [] };
        return {
          hits: [
            {
              id: 'b:phone',
              kind: 'brc',
              title: 'Telephone rates in France',
              locator: 'bsv-blockchain/BRCs/overlay/0099.md',
              excerpt: 'Nothing about the named specification.',
            },
            {
              id: 'b:real',
              kind: 'brc',
              title: 'BRC-62 transaction format',
              locator: 'bsv-blockchain/BRCs/transactions/0062-format.md',
              excerpt: 'BRC-62 transaction bytes.',
            },
          ],
        };
      },
      getResource: async () => ({ text: 'BRC-62 defines the format.' }),
    } as unknown as McpBridge;
    const g = await groundQuestion('What is BRC-62?', { mcp, corpus: null });
    expect(g.citations[0]?.title).toBe('BRC-62 background evaluation');
  });

  it('keeps the pinned capacity citation when retrieved citations already fill the panel', async () => {
    const mcp = {
      connected: true,
      investigate: async () => INSUFFICIENT_PKG,
      searchKnowledge: async (_q: string, filters?: { kind?: string[] }) => {
        if (!filters?.kind?.includes('essay')) return { hits: [] };
        return {
          hits: [1, 2, 3, 4, 5].map((n) => ({
            id: `e:${n}`,
            kind: 'essay',
            title: `On-chain scaling essay ${n}`,
            locator: `csw://essay/medium/scale-${n}`,
            excerpt: `Scaling essay ${n} on throughput.`,
          })),
        };
      },
      getResource: async () => ({ text: 'On-chain scaling is the measured path.' }),
    } as unknown as McpBridge;
    const curated = new CuratedReference(
      [],
      {
        evidenceText: 'DEMONSTRATED CAPACITY — 79.09 x 10^9 TPS.',
        citations: [
          {
            label: 'Horizontal Scaling (SSRN)',
            title: 'Horizontal Scaling of UTXO-Based Transaction Processing',
            url: 'https://papers.ssrn.com/sol3/papers.cfm?abstract_id=7219719',
          },
        ],
      },
      null,
    );
    const g = await groundQuestion('Can Bitcoin scale to a million TPS?', { mcp, corpus: null, curated });
    expect(g.citations.some((citation) => citation.url?.includes('abstract_id=7219719'))).toBe(true);
    expect(g.citations).toHaveLength(5);
    expect(g.evidenceText).toContain('DEMONSTRATED CAPACITY');
  });

  it('keeps the BRC-100 slot when a builder panel is already full', async () => {
    const mcp = {
      connected: true,
      investigate: async () => INSUFFICIENT_PKG,
      searchKnowledge: async (q: string, filters?: { kind?: string[] }) => {
        if (q === 'BRC-100') return { hits: [] };
        if (filters?.kind?.includes('essay')) {
          return {
            hits: [1, 2, 3, 4, 5].map((n) => ({
              id: `e:${n}`,
              kind: 'essay',
              title: `How to build a payment application ${n}`,
              locator: `csw://essay/medium/pay-${n}`,
              excerpt: `Build notes ${n}.`,
            })),
          };
        }
        if (filters?.kind?.includes('brc') || filters?.kind?.includes('doc')) {
          return {
            hits: [1, 2].map((n) => ({
              id: `b:${n}`,
              kind: 'brc',
              title: `Build primitive ${n}`,
              locator: `bsv-blockchain/BRCs/scripts/000${n}.md`,
              excerpt: `Primitive ${n} for a build.`,
            })),
          };
        }
        return { hits: [] };
      },
      getResource: async () => ({ text: 'Use a wallet when you build this.' }),
    } as unknown as McpBridge;
    const curated = new CuratedReference([], null, {
      evidenceText: 'IMPLEMENTATION STACK — BRC-100 leads the wallet interface.',
      citations: [
        {
          label: 'BRC-100',
          title: 'BRC-100',
          url: 'https://github.com/bsv-blockchain/BRCs/blob/master/wallet/0100.md',
        },
      ],
    });
    const g = await groundQuestion('How do I build a payment app?', { mcp, corpus: null, curated });
    expect(g.citations.some((citation) => citation.url?.includes('0100.md'))).toBe(true);
    expect(g.citations.length).toBeLessThanOrEqual(5);
    expect(g.evidenceText.startsWith('IMPLEMENTATION STACK')).toBe(true);
  });

  it('grounds a Satoshi-quote question on dated posts that share the subject', async () => {
    const docs: CorpusDoc[] = [
      {
        id: 'size',
        kind: 'post',
        title: 'Re: increase the block size limit',
        date: '2010-10-04T00:00:00Z',
        url: 'https://satoshi.nakamotoinstitute.org/posts/bitcointalk/485/',
        text: 'The block size limit can be phased in, so older versions are already obsolete.',
      },
      {
        id: 'fees',
        kind: 'post',
        title: 'Re: Always pay the transaction fee?',
        date: '2010-07-01T00:00:00Z',
        url: 'https://satoshi.nakamotoinstitute.org/posts/bitcointalk/1/',
        text: 'You should always pay the fee. The reward will not always be there.',
      },
    ];
    const g = await groundQuestion('What did Satoshi say about the block size limit?', {
      mcp: null,
      corpus: new SatoshiCorpus(docs),
    });
    expect(g.mode).toBe('corpus');
    expect(g.citations.some((citation) => citation.url?.includes('/485/'))).toBe(true);
    expect(g.citations.some((citation) => citation.url?.includes('/bitcointalk/1/'))).toBe(false);
    expect(g.citations[0]?.date).toBe('2010-10-04');
  });
});
