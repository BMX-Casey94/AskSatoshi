/**
 * Ask Satoshi — API server. Serves the chat endpoint (SSE), the awake/asleep status
 * endpoint, anonymous feedback tallies, and the built client in production. No accounts,
 * no chat persistence: the only state held server-side is the quota breaker, the answer
 * cache, and in-memory feedback counts (no identifiers).
 */

import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import { resolveChatInput } from './chatRequest.js';
import {
  buildCritiqueRequest,
  buildRevisionRequest,
  forbiddenTechLint,
  isAcceptableRevision,
  parseCritique,
} from './answerCritique.js';
import { Breaker } from './breaker.js';
import { AnswerCache, shouldCacheAnswer } from './cache.js';
import { noKnowledgeLine, SLEEP_LINES, WITTY, witty, WittyException, type ErrorCode } from './errors.js';
import {
  FEEDBACK_LIMIT_PER_MIN,
  FEEDBACK_RATE_LIMITED,
  feedbackAdminDecision,
  feedbackBodySchema,
  FeedbackCounters,
} from './feedback.js';
import { bareInputClarification, isBareOffTopicShape } from './bareInput.js';
import { deriveFollowUps } from './followUps.js';
import { runChain, type ChainRequest } from './llm.js';
import { latestSnapshotDate, McpBridge } from './mcp.js';
import {
  configuredTiers,
  eligibleTiers,
  evidenceBudgetFor,
  historyBudgetFor,
  type ProviderKeys,
} from './models.config.js';
import {
  buildCitationFilter,
  buildSystemPrompt,
  buildUserContent,
  filterUnusedCitations,
  groundQuestion,
  parseCitationFilter,
  pickInvitationSeed,
  pickStyleSeed,
  DIRECTORY_STYLE_SEED,
  questionClass,
  stopsForNoKnowledge,
} from './orchestrate.js';
import {
  buildQueryUnderstandingRequest,
  isPurelyPhatic,
  parseQueryUnderstanding,
  rewriteCacheKey,
  RewriteCache,
  shouldSkipRewrite,
  type QueryUnderstanding,
} from './queryUnderstanding.js';
import {
  expandShortQuery,
  mergeRetrievalQueries,
  ShortExpansionCache,
  shouldRunShortExpansion,
  type ShortExpansionOutcome,
} from './shortExpansion.js';
import { getActivity } from './satoshiActivity.js';
import { helmetOptions } from './security.js';
import { corpusUpdatedAt, loadCorpus } from './satoshiCorpus.js';
import { loadCoinGeekNews, newsFetchedAt } from './coingeekNews.js';
import { withNewsEvidence } from './newsGrounding.js';
import { directoryFetchedAt, loadBsvRadar } from './bsvRadar.js';
import { withDirectoryEvidence } from './directoryGrounding.js';
import { loadCuratedReference } from './curatedReference.js';
import { assembleTts, ttsStartupLine } from './tts/index.js';
import { loadQuoteIndex } from './quotes/index.js';
import { createQuotesRouter } from './quotes/routes.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
// Prefer the repo-root .env (documented location); allow server/.env to override.
dotenv.config({ path: resolve(__dirname, '../../.env') });
dotenv.config({ path: resolve(__dirname, '../.env'), override: true });

const PORT = Number(process.env.PORT ?? 8787);
// Bind address. Default 0.0.0.0 (all interfaces) preserves direct-hosting behaviour;
// set HOST=127.0.0.1 when behind a same-host reverse proxy (Caddy/nginx) so the app
// port is unreachable from the public internet except through the proxy's TLS.
const HOST = process.env.HOST ?? '0.0.0.0';
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGIN ?? 'http://localhost:5173')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

/**
 * Bound on the query-understanding pass. It gates grounding, so it must stay cheap:
 * on timeout the request fails open to the deterministic regex path below.
 */
const REWRITE_TIMEOUT_MS = 6_000;
/**
 * Bounds on the pre-delivery review pass. Review runs closed-door — the draft is
 * buffered, never streamed — so these bounds directly shape time-to-answer; a hung
 * provider must never hold the request. Both fail open to the original answer.
 */
const CRITIQUE_TIMEOUT_MS = 8_000;
const REVISION_TIMEOUT_MS = 20_000;
/** Answers shorter than this have nothing worth reviewing (courtesies, one-liners). */
const MIN_REVIEWABLE_ANSWER_CHARS = 300;

/** Heuristic: is this message a short follow-up that needs the prior question for context? */
function isFollowUp(text: string): boolean {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length >= 6) return false;
  return /\b(it|that|this|they|them|he|she|why|how|what about|and|but|so|more|else|again)\b/i.test(text);
}

/** Build a standalone retrieval query: follow-ups are anchored to the previous user question. */
function contextualQuery(question: string, priorUser: string | undefined): string {
  if (!priorUser || !isFollowUp(question)) return question;
  return `${priorUser} — ${question}`;
}

const keys: ProviderKeys = {
  gemini: process.env.GEMINI_API_KEY || undefined,
  groq: process.env.GROQ_API_KEY || undefined,
  openrouter: process.env.OPENROUTER_API_KEY || undefined,
};

const breaker = new Breaker();
const cache = new AnswerCache();
const feedback = new FeedbackCounters();
const rewriteCache = new RewriteCache();
const shortExpansionCache = new ShortExpansionCache();
const mcp = new McpBridge();
const corpus = loadCorpus();
const news = loadCoinGeekNews();
const directory = loadBsvRadar();
const curated = loadCuratedReference();
const tts = assembleTts();
const quoteIndex = loadQuoteIndex();

/**
 * When a warm-up wait last timed out. A child that cannot come up (e.g. a frozen
 * serverless invocation) must not tax every chat request with the warm-up wait —
 * after a miss we go straight to the corpus for a minute before trying again.
 */
let warmupMissedAt = 0;
const WARMUP_SKIP_MS = 60_000;

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

// The chat request contract (schema, ceilings, history sanitising) lives in
// chatRequest.ts so it is unit-testable without booting the server.

// ---------------------------------------------------------------------------
// App wiring
// ---------------------------------------------------------------------------

const app = express();
app.disable('x-powered-by');
// Vercel always sits behind its proxy; elsewhere TRUST_PROXY=1 opts in explicitly.
app.set('trust proxy', process.env.TRUST_PROXY === '1' || process.env.VERCEL ? 1 : false);
// Security headers (CSP included) live in security.ts — the connect-src list there
// is what lets desktop browsers reach BRC-100 wallets on localhost.
app.use(helmet(helmetOptions));
app.use(cors({ origin: ALLOWED_ORIGINS }));
app.use(express.json({ limit: '8mb' }));

// Anti-abuse burst ceiling only. The paid OpenRouter primary carries the traffic now,
// so the old free-quota guards (10/min, 40/day per IP) are gone; what remains is a
// generous per-IP limit no human chatter will hit, to blunt scripted spend against
// the paid key. RATE_LIMIT_PER_MIN overrides the default; 0 disables it entirely.
const parsedBurstLimit = Number(process.env.RATE_LIMIT_PER_MIN || 60);
const BURST_LIMIT_PER_MIN =
  Number.isFinite(parsedBurstLimit) && parsedBurstLimit >= 0 ? parsedBurstLimit : 60;
const burstLimiter = rateLimit({
  windowMs: 60_000,
  limit: BURST_LIMIT_PER_MIN,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: { code: 'RATE_LIMITED', message: WITTY.RATE_LIMITED } },
});
const chatGuards: express.RequestHandler[] = BURST_LIMIT_PER_MIN > 0 ? [burstLimiter] : [];

// Separate from the chat ceiling: thumbs are cheap, but a script should not be able
// to inflate the anonymous totals. The limiter keys on IP the same way chat does;
// the handler never reads or logs that address.
const feedbackLimiter = rateLimit({
  windowMs: 60_000,
  limit: FEEDBACK_LIMIT_PER_MIN,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: FEEDBACK_RATE_LIMITED,
});

// ---------------------------------------------------------------------------
// Status + health
// ---------------------------------------------------------------------------

function serviceStatus() {
  const ids = configuredTiers(keys).map((t) => t.id);
  const st = breaker.status(ids);
  // "Sources last refreshed" is the newest of the pinned snapshots (Satoshi corpus,
  // CoinGeek news, BSV Radar directory, BSV-AIO-MCP) — any refresh counts, so the stamp never lags one of them.
  const corpusUpdated = latestSnapshotDate([
    corpusUpdatedAt(),
    newsFetchedAt(),
    directoryFetchedAt(),
    mcp.snapshot?.fetchedAt,
  ]);
  return corpusUpdated ? { ...st, sleepLines: SLEEP_LINES, corpusUpdated } : { ...st, sleepLines: SLEEP_LINES };
}

app.get('/api/status', (_req, res) => {
  res.json(serviceStatus());
});

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    mcp: mcp.connected,
    // Which knowledge package and snapshot is live (null while the child is down).
    mcpSnapshot: mcp.snapshot,
    corpus: corpus !== null,
    curated: curated !== null,
    // Diagnostic only — helps explain a down MCP on serverless without leaking internals.
    mcpError: mcp.connected ? null : mcp.lastConnectError,
  });
});

app.get('/api/satoshi-activity', (_req, res) => {
  res.json(getActivity());
});

// Anonymous thumbs. The body is rating plus an optional retrieval mode — anything else
// is a 400, and the response carries no tally (that stays on the admin route).
app.post('/api/feedback', feedbackLimiter, (req, res) => {
  const parsedFeedback = feedbackBodySchema.safeParse(req.body);
  if (!parsedFeedback.success) {
    res.status(400).json({
      error: { code: 'BAD_INPUT', message: 'Feedback needs a rating of up or down, and nothing else.' },
    });
    return;
  }
  feedback.record(parsedFeedback.data.rating, parsedFeedback.data.mode);
  res.status(204).end();
});

// Aggregate counts for the operator. Unset FEEDBACK_ADMIN_TOKEN → 404, so the route
// does not advertise itself. A configured token is compared in constant time.
app.get('/api/feedback/summary', (req, res) => {
  const decision = feedbackAdminDecision(req.get('authorization'), process.env.FEEDBACK_ADMIN_TOKEN);
  if (decision === 'unconfigured') {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found.' } });
    return;
  }
  if (decision === 'denied') {
    res.status(401).json({ error: { code: 'UNAUTHORISED', message: 'Unauthorised.' } });
    return;
  }
  res.json(feedback.summary());
});

// ---------------------------------------------------------------------------
// Chat (SSE)
// ---------------------------------------------------------------------------

function sseWrite(res: express.Response, event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

app.post('/api/chat', chatGuards, async (req: express.Request, res: express.Response) => {
  // Schema, size, magic bytes, and the blank-with-image default. Image bytes are
  // not logged. Oversize and magic mismatches are IMAGE_REJECTED; other bad bodies
  // are BAD_INPUT. A blank latest turn with an image becomes the default question.
  const resolved = resolveChatInput(req.body);
  if (!resolved.ok) {
    res.status(400).json({ error: witty(resolved.code) });
    return;
  }
  const { messages, image, depth, question } = resolved.value;

  // Asleep before we spend anything.
  const preStatus = serviceStatus();
  if (preStatus.state === 'asleep') {
    res.status(503).json({ error: witty('EXHAUSTED', preStatus.retryAfter) });
    return;
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();

  const controller = new AbortController();
  req.on('close', () => controller.abort());
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 15_000);
  const finish = () => {
    clearInterval(heartbeat);
    res.end();
  };

  const sendError = (code: ErrorCode, retryAfter?: string) => {
    sseWrite(res, 'error', witty(code, retryAfter));
    finish();
  };

  // Prior user question (for contextualising follow-ups) and whether this is a
  // standalone question we may safely cache.
  const priorMessages = messages.slice(0, -1);
  const priorUser = [...priorMessages].reverse().find((m) => m.role === 'user')?.content;
  const standalone = !isFollowUp(question) || priorMessages.length === 0;
  // Contested questions are never cached as oracles — each ask gets a fresh,
  // freshly-grounded answer rather than the first visitor's phrasing served for hours.
  // A non-default depth changes wording; the cache key is the question alone, so those
  // requests bypass the cache on both the read and the write.
  const cacheable = shouldCacheAnswer({
    standalone,
    hasImage: Boolean(image),
    contested: questionClass(question) === 'contested',
    depth,
  });
  // If this thread already asked the same question, bypass the cache so the user gets a
  // freshly-phrased answer rather than a byte-identical repeat.
  const alreadyAskedInThread = priorMessages.some(
    (m) => m.role === 'user' && AnswerCache.key(m.content) === AnswerCache.key(question),
  );
  // A bare off-topic word ("Sourdough") must not be served from a cached essay, and
  // must not spend a rewrite call. Title-relevant evidence, checked after grounding,
  // can still let it through.
  const bareShape = isBareOffTopicShape(question, {
    hasImage: Boolean(image),
    followUp: !standalone,
  });
  const serveFromCache = cacheable && !alreadyAskedInThread && !bareShape;

  try {
    // 1. Cache first — identical standalone questions cost nothing. Follow-ups and
    //    same-thread repeats are never served from cache.
    if (serveFromCache) {
      const cached = cache.get(question);
      if (cached) {
        const followUps = cached.followUps ?? deriveFollowUps(cached.citations, question);
        sseWrite(res, 'delta', { text: cached.text });
        sseWrite(res, 'meta', { mode: cached.mode, citations: cached.citations, cached: true, followUps });
        sseWrite(res, 'done', {});
        finish();
        return;
      }
    }

    // 2. Ground the question: MCP snapshot, then Satoshi's own writings. Follow-ups
    //    are retrieved against a contextualised query so pronouns resolve correctly.
    //    If the MCP child is still waking up, tell the client and give it a short window
    //    first — this keeps the first answer after idle grounded without ever hanging
    //    the request. Cached answers above never pay the wait, and a recently timed-out
    //    warm-up is not retried for a minute (see WARMUP_SKIP_MS).
    if (!mcp.connected && Date.now() - warmupMissedAt > WARMUP_SKIP_MS) {
      sseWrite(res, 'status', { phase: 'warming' });
      if (await mcp.waitUntilConnected()) warmupMissedAt = 0;
      else warmupMissedAt = Date.now();
      // Warm-up is over: hand the client back to its normal progress cycle so the
      // warm-up line never outlives the actual wait.
      sseWrite(res, 'status', { phase: 'grounding' });
    }

    // 2a. Query understanding: one small structured pass turns the latest message (plus
    //     the recent conversation) into a standalone retrieval query and a few variant
    //     phrasings in document vocabulary. Retrieval is lexical on both sides (SQLite
    //     FTS in the MCP, BM25 in the corpus), so this bridges the vocabulary gap —
    //     "why did you leave Bitcoin" reaches the essay that says "withdrew from public
    //     view", and "NAR/DAR" reaches "Network Access Rules (NAR)". Best-effort and
    //     fail-open: skipped for strong protocol identifiers and courtesies, cached per
    //     question+context, bounded by a tight timeout; any failure falls back to the
    //     deterministic regex contextualiser.
    const hasKeys = !!(keys.gemini || keys.groq || keys.openrouter);
    const firstUsable = eligibleTiers(keys, !!image).find((t) => breaker.isUsable(t.id));
    const historyBudget = historyBudgetFor(firstUsable);

    // Helper: build the windowed chat history (newest-first up to the tier's budget),
    // stripping stale [n] citation markers from earlier turns.
    const buildHistory = (): ChainRequest['history'] => {
      const stripCites = (s: string) => s.replace(/\[\d{1,2}\]/g, '').replace(/ {2,}/g, ' ');
      const windowed = messages.slice(-historyBudget.maxMessages - 1, -1);
      const out: ChainRequest['history'] = [];
      let chars = 0;
      for (let i = windowed.length - 1; i >= 0; i--) {
        const m = windowed[i]!;
        if (chars + m.content.length > historyBudget.maxChars) break;
        out.unshift({ role: m.role, content: stripCites(m.content) });
        chars += m.content.length;
      }
      return out;
    };

    // Fast-path for purely phatic social niceties ("Thanks", "Hello", "Got it", "Bye"):
    // skip retrieval, rewrite, citation filtering, and review completely so we never
    // re-inject evidence or repeat previous answers.
    if (!image && hasKeys && isPurelyPhatic(question)) {
      const picked = buildHistory();
      const result = await runChain(
        {
          system: buildSystemPrompt('none', undefined, { conversational: true }),
          history: picked,
          userContent: buildUserContent(question),
        },
        {
          keys,
          breaker,
          signal: controller.signal,
          onDelta: () => undefined,
          buffered: true,
        },
      );
      sseWrite(res, 'delta', { text: result.text });
      sseWrite(res, 'meta', { mode: 'none', general: true, citations: [], followUps: [] });
      sseWrite(res, 'done', {});
      finish();
      return;
    }

    // Constrained mode: when two or fewer tiers can take a request right now, spend the
    // scarce quota on the answer alone and skip the auxiliary rewrite/filter calls.
    // Those calls are fail-open enhancements — under a rate squeeze they only multiply
    // token burn and push the answer itself over the per-minute cap.
    const tierIds = configuredTiers(keys).map((t) => t.id);
    const constrained = hasKeys && breaker.usableCount(tierIds) <= 2;
    if (constrained) {
      console.info(
        `[chat] constrained mode (${breaker.usableCount(tierIds)}/${tierIds.length} tiers usable) — skipping rewrite and citation filter`,
      );
    }
    let understanding: QueryUnderstanding | undefined;
    // Short inputs can miss the index on spelling ("op return", "merkle"). The
    // expansion runs beside the rewrite, capped at 2s, and only adds search queries.
    // It does not replace the question, and it does not run for greetings, specs,
    // news, the directory, or a bare off-topic word. A failure leaves retrieval unchanged.
    const expansionPromise: Promise<ShortExpansionOutcome> = shouldRunShortExpansion({
      question,
      hasKeys,
      hasImage: Boolean(image),
      constrained,
    })
      ? (() => {
          const expansionAbort = new AbortController();
          const stopExpansion = () => expansionAbort.abort();
          if (controller.signal.aborted) stopExpansion();
          else controller.signal.addEventListener('abort', stopExpansion, { once: true });
          return expandShortQuery(
            question,
            async (req) => {
              const res = await runChain(
                { system: req.system, history: [], userContent: req.userContent },
                { keys, breaker, signal: expansionAbort.signal, onDelta: () => undefined },
              ).catch(() => null);
              return res?.text ?? null;
            },
            {
              priorUser,
              cache: shortExpansionCache,
              hasKeys,
              hasImage: Boolean(image),
              constrained,
              abort: stopExpansion,
            },
          ).finally(() => controller.signal.removeEventListener('abort', stopExpansion));
        })()
      : Promise.resolve({ phrases: [], status: 'skipped' });
    if (hasKeys && !image && !constrained && !bareShape && !shouldSkipRewrite(question)) {
      const cacheKey = rewriteCacheKey(question, priorUser);
      understanding = rewriteCache.get(cacheKey);
      if (!understanding) {
        const rewriteReq = buildQueryUnderstandingRequest(question, priorMessages);
        const rewriteRes = await Promise.race([
          runChain(
            { system: rewriteReq.system, history: [], userContent: rewriteReq.userContent },
            { keys, breaker, signal: controller.signal, onDelta: () => undefined },
          ).catch(() => null),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), REWRITE_TIMEOUT_MS)),
        ]);
        if (rewriteRes) {
          understanding = parseQueryUnderstanding(rewriteRes.text, question, priorUser);
          if (understanding) rewriteCache.set(cacheKey, understanding);
        }
        // Privacy: operational logs record the outcome of the pass only, never the user's
        // words or the rewritten query. Set DEBUG_REWRITE=1 locally to see the content.
        if (process.env.DEBUG_REWRITE === '1' && process.env.NODE_ENV !== 'production') {
          console.info(`[rewrite] "${question.slice(0, 80)}" → "${understanding?.query ?? ''}"`);
        }
        if (understanding) {
          console.info(
            `[rewrite] ok (variants: ${understanding.variants.length}${understanding.followUp ? ', followUp' : ''})`,
          );
        } else if (rewriteRes) {
          console.info('[rewrite] discarded (unparseable reply)');
        } else {
          console.info('[rewrite] no reply (timeout or provider error)');
        }
      }
    }

    const expansion = await expansionPromise;
    if (expansion.status === 'ok' || expansion.status === 'empty' || expansion.status === 'cache') {
      console.info(`[short-expand] ${expansion.status} (phrases: ${expansion.phrases.length})`);
    } else if (expansion.status === 'discarded') {
      console.info('[short-expand] discarded (unparseable reply)');
    } else if (expansion.status === 'timeout') {
      console.info('[short-expand] no reply (timeout or provider error)');
    }

    // LLM router decided no new retrieval is needed (e.g. "summarise that in 3 bullets",
    // "you're repeating yourself"). Answer directly from chat history without re-injecting
    // the same evidence pack. Never skip retrieval for in-depth requests — they must always
    // check the record for maximum context.
    if (
      !image &&
      hasKeys &&
      depth !== 'indepth' &&
      understanding?.needsRetrieval === false &&
      priorMessages.length > 0
    ) {
      const picked = buildHistory();
      const result = await runChain(
        {
          system: buildSystemPrompt('none', undefined, { conversational: true, depth }),
          history: picked,
          userContent: buildUserContent(question),
        },
        {
          keys,
          breaker,
          signal: controller.signal,
          onDelta: () => undefined,
          buffered: true,
        },
      );
      sseWrite(res, 'delta', { text: result.text });
      sseWrite(res, 'meta', { mode: 'none', general: true, citations: [], followUps: [] });
      sseWrite(res, 'done', {});
      finish();
      return;
    }

    const retrievalQuery = understanding?.query ?? contextualQuery(question, priorUser);
    const variants = mergeRetrievalQueries(understanding?.variants ?? [], expansion.phrases);
    const baseGrounding = await groundQuestion(retrievalQuery, { mcp, corpus, curated }, {
      variants: variants.length > 0 ? variants : undefined,
      originalQuestion: question,
      // investigate resolves follow-up references when given the prior turn as context —
      // but only forward it when this message actually is a follow-up, or unrelated
      // prior context would pollute a standalone question's retrieval.
      context: priorUser && (!standalone || understanding?.followUp) ? priorUser : undefined,
      // Depth selects historian primaries and developer spec bias. It does not change
      // fact or builder classification. Depth requests already skip the answer cache.
      depth,
    });
    // Pinned CoinGeek reporting joins the evidence only for event-type questions (judged
    // on the user's own words). Such answers are time-sensitive, so they skip the cache.
    const { grounding: newsGrounding, usedNews } = withNewsEvidence(baseGrounding, question, understanding?.variants, news);
    // Pinned BSV Radar listings join the evidence only for catalogue questions (judged
    // on the user's own words). The catalogue goes stale, so those answers skip the cache.
    const { grounding, usedDirectory } = withDirectoryEvidence(
      newsGrounding,
      question,
      understanding?.variants,
      directory,
    );
    // A bare noun with nothing title-relevant is not a question. Answer it here, in
    // voice, without a model call, so it cannot be recast as a Bitcoin lesson.
    // Same client flags as any other ungrounded reply: general, no citations, and
    // this return skips review and the cache write.
    const clarification = bareInputClarification(question, grounding, {
      hasImage: Boolean(image),
      followUp: !standalone,
    });
    if (clarification) {
      sseWrite(res, 'delta', { text: clarification });
      sseWrite(res, 'meta', { mode: 'none', general: true, citations: [], followUps: [] });
      sseWrite(res, 'done', {});
      finish();
      return;
    }

    // Nothing retrieved. A text question ends here: the no-knowledge line, mode
    // 'none', empty citations, and no model call. An attached image is not a miss —
    // the picture still has to reach a vision model. That path reports the same
    // mode and empty citations once the model has answered.
    if (stopsForNoKnowledge(grounding.mode, Boolean(image), hasKeys)) {
      sseWrite(res, 'delta', { text: noKnowledgeLine(question) });
      sseWrite(res, 'meta', { mode: 'none', citations: [], followUps: [] });
      sseWrite(res, 'done', {});
      finish();
      return;
    }

    // 3. Trim history to the active tier's budget (compact for free tiers, roomy for paid 1M).
    const picked = buildHistory();

    // Run a strict citation relevance filter in parallel with the answer — it needs only
    // the question and candidate citations, so it adds no latency. Word-sense false
    // positives (a logo post matching "scaling" in the image sense) survive lexical
    // retrieval; this semantic pass rejects them. Best-effort: any error, timeout, or
    // garbled reply fails open to the unfiltered list.
    const filterReq = buildCitationFilter(question, grounding.citations);
    const filterPromise: Promise<{ text: string } | null> =
      filterReq && hasKeys && !image && !constrained
        ? runChain(
            { system: filterReq.system, history: [], userContent: filterReq.userContent },
            { keys, breaker, signal: controller.signal, onDelta: () => undefined },
          ).catch(() => null)
        : Promise.resolve(null);

    // Trim the evidence block when the request is headed for a free tier, so the whole
    // grounded prompt fits under that tier's per-minute token ceiling. Paid tiers (the
    // funded OpenRouter primary) have a 1M context and get the full evidence.
    const evidenceBudget = evidenceBudgetFor(firstUsable);
    // One prompt context for the draft and any revision. Follow-up turns omit the
    // formulaic style seed so the reply flows naturally from the thread, and closing
    // invitations are suppressed whenever the prior assistant turn ended with a question.
    const isFollowUpTurn = !standalone || Boolean(understanding?.followUp);
    const priorAssistant = [...picked].reverse().find((m) => m.role === 'assistant')?.content;
    const styleSeed = usedDirectory
      ? DIRECTORY_STYLE_SEED
      : isFollowUpTurn
        ? undefined
        : pickStyleSeed(question, depth);
    const invitationSeed = pickInvitationSeed(priorAssistant);
    const promptCtx = {
      questionClass: questionClass(question),
      styleSeed,
      invitationSeed,
      leadAngle: grounding.leadAngle,
      evidenceChars: evidenceBudget,
      depth,
      hasImage: Boolean(image),
    };
    // The draft is generated closed-door: tokens are buffered, never streamed, so the
    // user only ever sees the final reviewed answer. Buffering also makes mid-stream
    // provider failover safe — nothing was shown, so a fresh attempt cannot double a
    // visible answer.
    const result = await runChain(
      {
        system: buildSystemPrompt(grounding.mode, grounding, promptCtx),
        history: picked,
        userContent: buildUserContent(question, grounding),
        image,
      },
      {
        keys,
        breaker,
        signal: controller.signal,
        onDelta: () => undefined,
        buffered: true,
      },
    );

    // The filter started in parallel, so by now it is almost always done; the 8s race is
    // just a safety bound so a hung filter never delays the citations.
    const filterRes = await Promise.race([
      filterPromise,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 8_000)),
    ]);
    let citations = grounding.citations;
    if (filterRes) {
      const keep = parseCitationFilter(filterRes.text, citations.length);
      // Apply only a parseable, non-empty result. An empty/all-rejected or garbled result
      // fails open — a grounded answer must have drawn on something, so an empty filter
      // result is treated as a filter miss, not a reason to show zero sources.
      if (keep && keep.length > 0) citations = keep.map((i) => citations[i]!).filter(Boolean);
    }
    // 5. Adversarial review, closed-door. The draft has NOT been shown to the user;
    //    a reviewer pass checks it against the evidence — factual fidelity, forbidden
    //    technology, and (for builder questions) whether the best-fit primitive was
    //    chosen — and a revise verdict triggers one rewrite. Only the settled text is
    //    ever delivered. Fail-open throughout: any error, timeout or garbled reply
    //    ships the original draft. Image requests skip review — the picture is not in
    //    the evidence the reviewer sees, including when retrieval returned nothing.
    //    Constrained and trivially short answers skip it too.
    let finalText = result.text;
    let wasRevised = false;
    const reviewable =
      hasKeys &&
      !constrained &&
      !image &&
      // No evidence to review against: a miss answered from general knowledge is not reviewable.
      grounding.mode !== 'none' &&
      result.text.trim().length >= MIN_REVIEWABLE_ANSWER_CHARS;
    if (reviewable) {
      // The wait from here is review, not retrieval — tell the client so its progress
      // label stays honest instead of claiming tokens are flowing.
      sseWrite(res, 'status', { phase: 'reviewing' });
      try {
        // Deterministic observability signal alongside the model review — a lint hit
        // is not itself a verdict (mentioning Lightning as critique is legitimate).
        const lint = forbiddenTechLint(result.text);
        if (lint.length > 0) console.info(`[chat] forbidden-tech lint: ${lint.join(', ')}`);

        // The reviewer judges the answer against the evidence AS THE ANSWER MODEL SAW
        // it (same free-tier trim) — flagging an omission against evidence the writer
        // never received would produce unfair revisions.
        const answerEvidence =
          evidenceBudget !== undefined && grounding.evidenceText.length > evidenceBudget
            ? `${grounding.evidenceText.slice(0, evidenceBudget)}…`
            : grounding.evidenceText;
        const cReq = buildCritiqueRequest(question, answerEvidence, result.text);
        let critiqueErr: unknown;
        const cRes = await Promise.race([
          runChain(
            { system: cReq.system, history: [], userContent: cReq.userContent },
            { keys, breaker, signal: controller.signal, onDelta: () => undefined },
          ).catch((e: unknown) => {
            critiqueErr = e;
            return null;
          }),
          new Promise<null>((resolveRace) =>
            setTimeout(() => {
              critiqueErr = critiqueErr ?? new Error(`critique timed out after ${CRITIQUE_TIMEOUT_MS}ms`);
              resolveRace(null);
            }, CRITIQUE_TIMEOUT_MS),
          ),
        ]);
        const critique = cRes ? parseCritique(cRes.text) : undefined;
        if (!critique) {
          const why = cRes
            ? `unparseable reply: ${cRes.text.slice(0, 120).replace(/\s+/g, ' ')}`
            : `call failed: ${critiqueErr instanceof Error ? critiqueErr.message : String(critiqueErr)}`;
          console.info(`[chat] critique: unavailable (${why}) — original answer stands`);
        } else if (critique.verdict === 'pass') {
          console.info('[chat] critique: pass');
        }
        if (critique?.verdict === 'revise') {
          console.info(
            `[chat] critique: revise (${critique.kind ?? 'unclassified'}, ${critique.issues.length} issue(s))`,
          );
          const rReq = buildRevisionRequest(question, result.text, critique);
          const rRes = await Promise.race([
            runChain(
              {
                // Same persona prompt the answer was written under — the revision must
                // stay in voice, at the same depth, and grounded in the same evidence.
                system: buildSystemPrompt(grounding.mode, grounding, promptCtx),
                history: picked,
                userContent: rReq.userContent,
              },
              { keys, breaker, signal: controller.signal, onDelta: () => undefined, buffered: true },
            ).catch(() => null),
            new Promise<null>((resolveRace) => setTimeout(() => resolveRace(null), REVISION_TIMEOUT_MS)),
          ]);
          const revised = rRes?.text.trim();
          // Guard on corruption, not length: a revision cut off by the output-token
          // cap is never an improvement; a deliberately shorter or longer one is.
          if (isAcceptableRevision(revised, rRes?.truncated ?? false)) {
            finalText = revised;
            wasRevised = true;
          }
        }
      } catch (reviewErr) {
        // Fail open: the original answer stands.
        console.warn('[chat] critique failed:', reviewErr instanceof Error ? reviewErr.message : reviewErr);
      }
    }

    // Usage floor: relevance to the question is not usage in the answer. Drop sources
    // the settled text does not reflect (deterministic, fail-open — see the function).
    // Runs once, after review, so the sources shown and cached match the delivered text.
    // A retrieval miss that continued because of an image must not grow citations.
    if (grounding.mode === 'none') citations = [];
    const finalCitations = filterUnusedCitations(finalText, citations);
    const followUps = deriveFollowUps(finalCitations, question);

    // 6. Deliver the settled answer in one shot — the same shape the cache path uses.
    sseWrite(res, 'delta', { text: finalText });
    sseWrite(res, 'meta', {
      mode: grounding.mode,
      // A retrieval miss answered by the model: the client labels it "general knowledge".
      ...(grounding.mode === 'none' && !image ? { general: true } : {}),
      citations: finalCitations,
      tier: result.tierId,
      revised: wasRevised,
      followUps,
    });
    sseWrite(res, 'done', {});

    // A message the understanding pass flagged as a follow-up is never cached as a
    // standalone oracle: its answer only makes sense against this conversation. The
    // write happens after the review pass so future visitors are served the revised
    // answer, not the pre-review draft.
    if (cacheable && !usedNews && !usedDirectory && !understanding?.followUp && grounding.mode !== 'none') {
      cache.set(question, { text: finalText, mode: grounding.mode, citations: finalCitations, followUps });
    }
    finish();
  } catch (err) {
    if (err instanceof WittyException) {
      sendError(err.wittyError.code, err.wittyError.retryAfter);
      return;
    }
    if (err instanceof Error && err.message === 'CLIENT_DISCONNECTED') {
      finish();
      return;
    }
    console.error('[chat] unexpected error:', err);
    sendError('PROVIDER_ERROR');
  }
});

app.use('/api/tts', tts.router);
// Verified Satoshi-only quote search for the Voice Studio. Read-only, with its own
// limiter so paging through quotes never spends the chat burst budget.
app.use('/api/quotes', createQuotesRouter(quoteIndex));

// ---------------------------------------------------------------------------
// Static client (production build)
// ---------------------------------------------------------------------------

// The client builds into the repo-root public/ folder. On Vercel this whole block is
// inert (the CDN serves public/ before requests reach the function); it exists so
// `npm start` keeps serving the SPA on long-running hosts and locally.
const clientDist = join(__dirname, '..', '..', 'public');
if (existsSync(clientDist)) {
  app.use(express.static(clientDist));
  // Express 5 / path-to-regexp v8: '*' is invalid; a bare middleware is the SPA fallback.
  app.use((req, res, next) => {
    if (req.method !== 'GET' || req.path.startsWith('/api/')) return next();
    res.sendFile(join(clientDist, 'index.html'));
  });
}

// Last: turn body-parser SyntaxErrors (and anything else uncaught) into witty JSON
// instead of Express's default HTML stack page.
app.use(
  (err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof SyntaxError) {
      res.status(400).json({ error: witty('BAD_INPUT') });
      return;
    }
    console.error('[http] unhandled error:', err instanceof Error ? err.message : err);
    res.status(500).json({ error: witty('PROVIDER_ERROR') });
  },
);

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

mcp.connect().catch((err) => {
  console.warn('[mcp] initial connect failed (will retry in background):', err instanceof Error ? err.message : err);
});
console.info(ttsStartupLine(tts));

// On Vercel the module is imported as a function handler — listening is the platform's
// job. Everywhere else (npm start, tsx dev) we bind the port ourselves.
if (!process.env.VERCEL) {
  const httpServer = app.listen(PORT, HOST, () => {
    const tiers = configuredTiers(keys).map((t) => t.id);
    console.log(`[ask-satoshi] listening on ${HOST}:${PORT}`);
    console.log(`[ask-satoshi] model tiers configured: ${tiers.length > 0 ? tiers.join(', ') : 'NONE (set API keys in .env)'}`);
    // Per-provider presence (never the key values) so an empty/misread .env is obvious
    // in the journal. The VPS failure mode is exactly this: keys present in the file
    // but not reaching the process.
    const presence = (['gemini', 'groq', 'openrouter'] as const)
      .map((p) => `${p}=${keys[p] ? 'set' : 'MISSING'}`)
      .join(' ');
    console.log(`[ask-satoshi] provider keys: ${presence}`);
  });

  httpServer.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[ask-satoshi] port ${PORT} is already in use — stop the other process or set PORT in .env`);
    } else {
      console.error('[ask-satoshi] failed to listen:', err.message);
    }
    process.exit(1);
  });

  process.on('SIGTERM', () => void mcp.close());
  process.on('SIGINT', () => void mcp.close());
}

export default app;
