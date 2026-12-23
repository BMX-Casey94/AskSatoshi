/**
 * Public read-only quote search API. Mounted at /api/quotes.
 *
 * The router carries its own rate limiter rather than sharing the chat burst limiter:
 * searching is cheap but scriptable, and a visitor paging through quotes must never eat
 * into the budget for asking questions.
 *
 * Privacy: the search term is user input. It is validated, passed to the index, and
 * never written to a log line, an error message or a response envelope.
 */

import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import type { SatoshiQuoteIndex } from './index.js';

export interface QuotesRouterOptions {
  rateLimitPerMin?: number;
}

const DEFAULT_RATE_LIMIT_PER_MIN = 90;

const MAX_QUERY_CHARS = 200;
const MIN_LIMIT = 1;
const MAX_LIMIT = 30;
const DEFAULT_LIMIT = 15;
const MIN_OFFSET = 0;
const MAX_OFFSET = 1000;

/**
 * Repeated query parameters (`?limit=1&limit=2`, `?q=a&q=b`) arrive as arrays, which the
 * coercion below turns into `NaN` and the string schema rejects outright. Rejecting is
 * the right answer: guessing which of two contradictory limits the caller meant would
 * make the response depend on parameter order.
 */
const searchQuery = z.object({
  q: z.string().trim().max(MAX_QUERY_CHARS).default(''),
  kind: z.enum(['all', 'quote', 'whitepaper', 'post', 'email']).default('all'),
  limit: z.coerce.number().int().min(MIN_LIMIT).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  offset: z.coerce.number().int().min(MIN_OFFSET).max(MAX_OFFSET).default(MIN_OFFSET),
});

const BAD_INPUT = {
  error: { code: 'QUOTES_BAD_INPUT', message: 'Invalid quote search parameters.' },
} as const;

export function createQuotesRouter(index: SatoshiQuoteIndex, opts?: QuotesRouterOptions): Router {
  const router = Router();

  router.use(
    rateLimit({
      windowMs: 60_000,
      limit: opts?.rateLimitPerMin ?? DEFAULT_RATE_LIMIT_PER_MIN,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
      message: { error: { code: 'RATE_LIMITED', message: 'Too many quote searches. Please wait a moment.' } },
    }),
  );

  router.get('/', (req, res) => {
    const parsed = searchQuery.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json(BAD_INPUT);
      return;
    }
    res.json(index.search(parsed.data));
  });

  return router;
}
