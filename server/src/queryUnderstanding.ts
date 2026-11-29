/**
 * Query understanding: a small structured LLM pass that turns the latest user message
 * (plus the recent conversation) into retrieval-ready queries BEFORE grounding runs.
 *
 * Why this exists: the knowledge base is searched lexically (SQLite FTS with AND-first
 * semantics on the MCP side, BM25 on the local corpus side), so a question fails when
 * its vocabulary doesn't meet the documents' vocabulary — "why did you leave Bitcoin"
 * never reaches the essay that says "withdrew from public view, rather disillusioned",
 * and "NAR/DAR" never reaches the essay that spells out "Network Access Rules (NAR)".
 *
 * The pass returns a standalone, context-resolved query plus a few alternative
 * phrasings in document vocabulary (multi-query retrieval). Everything here is pure
 * and fail-open: a malformed or unanchored model reply is discarded and the caller
 * falls back to the deterministic regex path. The module never calls a provider —
 * index.ts owns the runChain invocation, mirroring the citation filter's precedent.
 */

import { AnswerCache } from './cache.js';

export interface QueryUnderstanding {
  /** Standalone, context-resolved retrieval query. */
  query: string;
  /** Alternative phrasings in the vocabulary a source document would use. */
  variants: string[];
  /** True when the message only makes sense via the conversation — never cache those answers as standalone. */
  followUp: boolean;
  /** False when the turn is purely conversational or meta-feedback that should not re-query the knowledge base. */
  needsRetrieval?: boolean;
}

/**
 * Protocol/spec identifiers that already retrieve perfectly on their own. Shared with
 * the orchestrator's keyword extractor so both paths recognise the same strong signals.
 */
export const PROTOCOL_ID_SOURCE =
  '(?:BRC-?\\d+s?|OP_[A-Z0-9_]+|BEEF|SPV|UTXO|Rúnar|Runar|SDK|TS-?stack|Arc(?:ade)?|WoC)';

export function hasProtocolId(question: string): boolean {
  return new RegExp(`\\b${PROTOCOL_ID_SOURCE}\\b`, 'i').test(question);
}

/**
 * Coined ecosystem acronyms the snapshot spells out in full. The FTS layer needs the
 * expansion: "NAR/DAR" alone matches nothing, because the essays tokenise as
 * "network access rules" / "digital asset recovery". Append-only — the acronym stays.
 */
const TERM_EXPANSIONS: [RegExp, string][] = [
  [/\bNAR\b/i, 'Network Access Rules'],
  [/\bDAR\b/i, 'Digital Asset Recovery'],
];

export function expandTerms(text: string): string {
  let out = text;
  for (const [pattern, expansion] of TERM_EXPANSIONS) {
    if (pattern.test(out) && !out.toLowerCase().includes(expansion.toLowerCase())) {
      out = `${out} ${expansion}`;
    }
  }
  return out;
}

/**
 * Short substitute queries for vocabulary the FTS index does not share with the
 * question. These are issued beside the keyword query, never ANDed into it:
 * appending "withdrew" to "leave Bitcoin" would require both words in one document.
 * NAR/DAR stay on the append path in expandTerms.
 */
const PHRASE_EXPANSIONS: [RegExp, string][] = [
  [/\b1\s*mb\b/i, 'block size limit'],
  // The direction-change card says "hijacked". "co-opt" never appears in it.
  [/\bco-?opt(?:ed|ing|s)?\b/i, 'hijacked'],
];

/**
 * "withdrew" is the document's word for a departure. It must not fire on every
 * "left": "nodes can leave and rejoin", "on the left", and "leave the block size"
 * are different questions. The cue is departure phrasing — why someone left,
 * "you left", "left Bitcoin", "left the project".
 */
export function isDepartureLeaving(text: string): boolean {
  const protocolObject = /\b(?:leave|left|leaving)\s+(?:the\s+)?(?:block|size|limit|fee|fees)\b/i;
  if (protocolObject.test(text)) return false;
  if (/\b(?:leave|left|leaving)\s+(?:bitcoin|the\s+project)\b/i.test(text)) return true;
  // "you left", "why did he leave", "Satoshi left". The person has to sit next to
  // the verb so "why did the nodes leave" and "you mean by nodes can leave" do not.
  if (/\b(?:you|he|she|i|satoshi|nakamoto)\s+(?:leave|left|leaving)\b/i.test(text)) return true;
  return false;
}

export function phraseExpansionQueries(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (expansion: string) => {
    const key = expansion.toLowerCase();
    if (seen.has(key) || text.toLowerCase().includes(key)) return;
    seen.add(key);
    out.push(expansion);
  };
  for (const [pattern, expansion] of PHRASE_EXPANSIONS) {
    if (pattern.test(text)) add(expansion);
  }
  if (isDepartureLeaving(text)) add('withdrew');
  return out;
}

/**
 * Known head-noun phrases. A long AND query ("Merkle branch prove inclusion") misses
 * the document that only says "merkle"; the short phrase is searched as well.
 */
const HEAD_COMPOUNDS: [RegExp, string][] = [
  [/\bblock\s+size\b/i, 'block size'],
  [/\bdouble[-\s]?spending\b/i, 'double spend'],
  [/\bdouble[-\s]?spend\b/i, 'double spend'],
  [/\bproof\s+of\s+work\b/i, 'proof of work'],
  [/\bhash\s+functions?\b/i, 'hash function'],
  [/\bpublic[-\s]?keys?\b/i, 'public key'],
  [/\bprivate\s+keys?\b/i, 'private key'],
  [/\bmerkle\b/i, 'merkle'],
  [/\bcoinbases?\b/i, 'coinbase'],
  [/\bop_return\b/i, 'OP_RETURN'],
  [/\butxos?\b/i, 'UTXO'],
];

const HEAD_VERBS = new Set([
  'prove', 'proves', 'proving', 'create', 'creates', 'creating', 'created', 'prevent', 'prevents',
  'prevented', 'show', 'shows', 'need', 'needs', 'work', 'works', 'make', 'makes', 'stay', 'stays',
  'mean', 'means', 'meant', 'include', 'included', 'includes',
]);

/**
 * A second, short FTS query: a known compound ("block size", "merkle", "coinbase")
 * or, when the keyword string is long, its first non-verb subject word. Undefined
 * when that phrase is already the whole keyword query.
 */
export function headNounQuery(text: string): string | undefined {
  const keywords = extractKeywords(text);
  const tokens = keywords?.split(/\s+/).filter(Boolean) ?? [];
  const keywordNorm = tokens.join(' ').toLowerCase();
  for (const [pattern, phrase] of HEAD_COMPOUNDS) {
    if (!pattern.test(text)) continue;
    if (keywordNorm === phrase.toLowerCase()) return undefined;
    if (tokens.length >= 2 || (tokens.length === 1 && tokens[0]!.toLowerCase() !== phrase.toLowerCase())) {
      return phrase;
    }
  }
  if (tokens.length < 3) return undefined;
  const head = tokens.find((token) => {
    const low = token.toLowerCase();
    return low.length > 3 && !HEAD_VERBS.has(low) && !/^(bitcoin|bitcoins|satoshi)$/i.test(low);
  });
  if (!head) return undefined;
  if (head.toLowerCase() === keywordNorm) return undefined;
  return head;
}

/** Phrase expansions plus the head-noun query, deduped, for a second search pass. */
export function supplementaryQueries(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const query of [...phraseExpansionQueries(text), headNounQuery(text) ?? '']) {
    const trimmed = query.trim();
    const key = trimmed.toLowerCase();
    if (!trimmed || seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/**
 * Extract the retrieval keywords from a natural-language question. The MCP's
 * `investigate` and `search_knowledge` are phrasing-sensitive: "What can you tell me
 * about BRC-100s?" retrieves nothing, whilst "BRC-100" returns the BRC-100 document as
 * the top hit. Pull out the subject terms — protocol identifiers (BRC-100, BEEF,
 * OP_RETURN), capitalised/coined terms, and content words — so the fallback search
 * queries the subject, not the conversational wrapper. Returns undefined when no
 * useful keyword can be isolated (caller then uses the raw question).
 *
 * Shared with the orchestrator (re-exported from there) so evidence packing and
 * retrieval use one term list.
 */
export function extractKeywords(question: string): string | undefined {
  const q = question.trim();
  if (!q) return undefined;

  // Strongest signal: explicit protocol/spec identifiers. BRC-100, OP_CHECKSIG, BEEF,
  // SPV, Rúnar, UTXO, etc. A trailing plural 's' on a BRC id is stripped in the
  // normalisation below so "BRC-100s" resolves to the spec id "BRC-100".
  const idMatches = q.match(new RegExp(`\\b${PROTOCOL_ID_SOURCE}\\b`, 'gi'));
  if (idMatches && idMatches.length > 0) {
    const ids = [
      ...new Set(
        idMatches.map((m) => {
          const brc = /^BRC-?(\d+?)s?$/i.exec(m);
          return brc ? `BRC-${brc[1]}` : m;
        }),
      ),
    ]
      .slice(0, 3)
      .join(' ');
    return ids;
  }

  // Otherwise strip the conversational wrapper and keep content words. Comparative
  // framing (compare/versus/similar/two/both…) describes the asker's phrasing, not the
  // subject — it only dilutes the AND-semantics search on the MCP side.
  const STOP = new Set(
    ('a,an,and,are,as,at,be,been,but,by,can,could,did,do,does,for,from,had,has,have,he,her,his,how,i,if,in,into,is,it,its,me,my,of,on,or,so,tell,that,the,their,them,they,this,to,was,we,were,what,when,which,who,why,will,with,you,your,about,know,known,want,wanted,like,show,explain,describe,give,say,said,please,thanks,thank,' +
      'compare,compares,compared,comparing,comparable,comparison,versus,vs,similar,similarly,similarity,difference,differences,differ,between,help,relate,relates,related,relation,contrast,two,both').split(','),
  );
  const words = q
    // Slashes and dashes join distinct tokens ("NAR/DAR") — split them, don't fuse them.
    .replace(/[?!.,;:"'()\/–—]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 1 && !STOP.has(w.toLowerCase()));
  if (words.length === 0) return undefined;
  // Keep it tight: the subject is usually in the first few content words. Then append
  // the full names of any coined acronyms (NAR → Network Access Rules): the snapshot's
  // essays tokenise as the spelled-out phrase, so the acronym alone retrieves nothing.
  return expandTerms(words.slice(0, 6).join(' '));
}

/** Anaphora and back-references that mean "this message needs the conversation". */
const FOLLOW_UP_REFERENCE =
  /\b(it|that|this|they|them|those|these|he|she|him|her|both|same)\b|\bwhat about\b|\bthe two\b/i;

/** Whole-message pleasantries — a rewrite would add latency and quota spend for nothing. */
const COURTESY =
  /^(?:hi|hiya|hello|hey|yo|morning|afternoon|evening|thanks|thank you|cheers|ta|ok|okay|great|nice|cool|lovely|interesting|wow|lol|haha|bye|goodbye|noted|fair enough)\b[\s\w'’.,!-]*$/i;

/**
 * Deterministic fast-path for standalone social niceties ("Thanks", "Hello", "Got it",
 * "Bye", etc.). Anchored full-string match with no question mark: skips both the
 * query-understanding LLM call and knowledge-base retrieval so conversational turns
 * never re-inject evidence or repeat previous answers.
 */
const PURELY_PHATIC =
  /^(?:(?:hi|hello|hey|yo|hiya|howdy|greetings|good\s+(?:morning|afternoon|evening|day|night)|gm)(?:\s+(?:there|satoshi|nakamoto))?|(?:thanks|thank\s+you|thx|ty|cheers|ta|much\s+appreciated|appreciate\s+it)(?:\s+(?:satoshi|nakamoto|so\s+much|a\s+lot|very\s+much|mate))?|(?:ok|okay|k|got\s+it|gotcha|understood|makes\s+sense|fair\s+enough|noted|cool|nice|nice\s+one|great|awesome|brilliant|lovely|perfect|sounds\s+good|all\s+good|no\s+worries|will\s+do|roger|right)(?:\s+(?:thanks|thank\s+you|cheers|satoshi))?|(?:bye|goodbye|see\s+ya|see\s+you|later|cya|take\s+care|farewell)(?:\s+(?:satoshi|nakamoto))?)[.!,\s]*$/i;

export function isPurelyPhatic(question: string): boolean {
  const q = question.trim();
  if (!q || q.includes('?')) return false;
  if (hasProtocolId(q)) return false;
  return PURELY_PHATIC.test(q);
}

/**
 * When is the understanding pass NOT worth the latency/quota? Bare courtesies, and
 * standalone questions that already carry a strong protocol identifier — the
 * deterministic path retrieves those perfectly today.
 */
export function shouldSkipRewrite(question: string): boolean {
  const q = question.trim();
  if (!q) return true;
  if (isPurelyPhatic(q)) return true;
  if (q.split(/\s+/).length <= 8 && !q.includes('?') && COURTESY.test(q)) return true;
  return hasProtocolId(q) && !FOLLOW_UP_REFERENCE.test(q);
}

const QUERY_UNDERSTANDING_SYSTEM = [
  "You are the query-understanding stage of a retrieval system over a pinned Bitcoin knowledge base: Satoshi Nakamoto's 2008–2011 posts and emails, the later essay corpus of Bitcoin's designer (Medium/Substack), and the BSV protocol record (BRCs, Script opcodes, SDK and academy docs).",
  'Given the latest user message and the recent conversation, produce search queries that retrieve the right source documents. You never answer the question.',
  'Rules:',
  '- Resolve pronouns and references ("it", "that", "the two", "he") against the conversation so "query" stands alone.',
  '- Keep the user\'s subject terms verbatim in "query" — names, nouns, verbs and protocol identifiers (BRC-100, OP_CHECKSIG, BEEF) must survive unchanged.',
  '- Expand known acronyms by appending the full term (NAR → Network Access Rules, DAR → Digital Asset Recovery, SPV → Simplified Payment Verification). Keep the acronym too. Never invent an expansion you are unsure of.',
  '- Strip conversational padding (please, can you tell me, thanks).',
  '- "variants": up to 3 alternative phrasings of the same need, using the vocabulary a source document would actually use — technical terms, historical descriptions, synonyms. Documents rarely say "leave" or "move on"; they say "withdrew from public view", "departure", "disillusioned". Variants may drop the user\'s wording entirely.',
  '- Keep each variant TIGHT: 3 to 8 content words, no stopwords. The search is AND-first, so a single word that does not appear in the target document kills the whole variant. Short and dense beats long and descriptive.',
  '- Variants must differ from "query" and from each other. Bare search phrases — no questions, no padding, no punctuation flourish.',
  '- Set "needs_retrieval": false ONLY when the message needs no new knowledge-base lookup: pure meta-feedback ("you are repeating yourself", "stop asking questions"), pure shortening/reformatting of the previous answer ("summarise that in 3 bullets", "make that shorter"), or standalone social niceties. Always set "needs_retrieval": true for any factual, technical, historical, mixed message ("Thanks! What about SPV?"), or ANY request for more depth, detail, elaboration, or examples ("go deeper", "tell me more", "explain in more detail").',
  'Reply with ONLY a JSON object on one line, no prose, no markdown fences:',
  '{"needs_retrieval": true, "query": "<standalone query>", "variants": ["<phrasing>", ...], "followup": <true if the message only makes sense via the conversation, else false>}',
].join('\n');

const MAX_HISTORY_MESSAGES = 4;
const MAX_HISTORY_CHARS = 400;

export function buildQueryUnderstandingRequest(
  question: string,
  history: { role: 'user' | 'assistant'; content: string }[],
): { system: string; userContent: string } {
  const lines = history.slice(-MAX_HISTORY_MESSAGES).map((m) => {
    const speaker = m.role === 'assistant' ? 'Satoshi' : 'User';
    const text = m.content.replace(/\s+/g, ' ').trim();
    return `${speaker}: ${text.length > MAX_HISTORY_CHARS ? `${text.slice(0, MAX_HISTORY_CHARS)}…` : text}`;
  });
  const userContent = [
    ...(lines.length ? ['Conversation (oldest first):', ...lines, ''] : []),
    'Latest user message:',
    question,
  ].join('\n');
  return { system: QUERY_UNDERSTANDING_SYSTEM, userContent };
}

const MAX_QUERY_CHARS = 320;
const MAX_VARIANTS = 3;

/**
 * Stopwords for the anchor guard below. The guard exists to catch a catastrophic
 * rewrite (a model that invents an unrelated topic), not to enforce overlap — the
 * whole point of the pass is bridging vocabulary, so only genuinely shared subject
 * tokens count.
 */
const GUARD_STOP = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'then', 'than', 'them', 'they',
  'have', 'has', 'had', 'you', 'your', 'yours', 'what', 'when', 'where', 'which', 'who',
  'whom', 'why', 'how', 'are', 'was', 'were', 'will', 'would', 'could', 'should', 'does',
  'did', 'done', 'about', 'into', 'but', 'not', 'all', 'any', 'can', 'our', 'out', 'per',
  'say', 'she', 'him', 'his', 'her', 'its', 'too', 'use', 'used', 'via',
]);

function anchorTokens(text: string): Set<string> {
  const tokens = new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 3 && !GUARD_STOP.has(t)),
  );
  // Acronyms the user actually wrote (NAR, DAR, SPV) count as anchors even when short.
  for (const m of text.matchAll(/\b[A-Z0-9]{2,}\b/g)) tokens.add(m[0].toLowerCase());
  return tokens;
}

function sharesAnchor(query: string, question: string, context?: string): boolean {
  const anchors = anchorTokens(`${question} ${context ?? ''}`);
  return [...anchorTokens(query)].some((t) => anchors.has(t));
}

/**
 * Parse the model's reply into a QueryUnderstanding. Returns undefined on any
 * deviation — missing/oversized query, unparseable JSON, or a rewrite that shares no
 * vocabulary with the question and conversation — so the caller fails open.
 */
export function parseQueryUnderstanding(
  reply: string,
  question: string,
  context?: string,
): QueryUnderstanding | undefined {
  const match = /\{[\s\S]*\}/.exec(reply);
  if (!match) return undefined;
  let parsed: unknown;
  try {
    // Models sometimes emit raw newlines/tabs inside JSON strings, which strict
    // JSON.parse rejects. They are insignificant between tokens and safely become
    // spaces inside string values.
    parsed = JSON.parse(match[0].replace(/[\r\n\t]+/g, ' '));
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const obj = parsed as Record<string, unknown>;
  if (obj.needs_retrieval === false) {
    return { query: question.trim(), variants: [], followUp: obj.followup === true, needsRetrieval: false };
  }
  const query = typeof obj.query === 'string' ? obj.query.replace(/\s+/g, ' ').trim() : '';
  if (query.length < 3 || query.length > MAX_QUERY_CHARS) return undefined;
  if (!sharesAnchor(query, question, context)) return undefined;
  const seen = new Set<string>([query.toLowerCase()]);
  const variants: string[] = [];
  if (Array.isArray(obj.variants)) {
    for (const raw of obj.variants) {
      if (typeof raw !== 'string') continue;
      const clean = raw.replace(/\s+/g, ' ').trim();
      if (clean.length < 3 || clean.length > MAX_QUERY_CHARS) continue;
      const key = clean.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      variants.push(clean);
      if (variants.length >= MAX_VARIANTS) break;
    }
  }
  return { query, variants, followUp: obj.followup === true, needsRetrieval: true };
}

/** Cache key for a rewrite: the question plus the prior turn it was resolved against. */
export function rewriteCacheKey(question: string, priorUser?: string): string {
  return `${priorUser ? `${AnswerCache.key(priorUser)} » ` : ''}${AnswerCache.key(question)}`;
}

/**
 * In-memory LRU for rewrites, keyed by rewriteCacheKey. Same restart-safe rationale as
 * the answer cache: losing it just means one extra understanding call per question.
 */
export class RewriteCache {
  private readonly map = new Map<string, { value: QueryUnderstanding; ts: number }>();

  constructor(
    private readonly max = 200,
    private readonly ttlMs = 6 * 3_600_000,
  ) {}

  get(key: string): QueryUnderstanding | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (Date.now() - entry.ts > this.ttlMs) {
      this.map.delete(key);
      return undefined;
    }
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  set(key: string, value: QueryUnderstanding): void {
    this.map.delete(key);
    this.map.set(key, { value, ts: Date.now() });
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }
}
