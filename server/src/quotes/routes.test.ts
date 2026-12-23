import { createServer, type Server } from 'node:http';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VerifiedQuoteRecord } from './authenticity.js';
import { SatoshiQuoteIndex } from './index.js';
import { createQuotesRouter } from './routes.js';

interface LiveApp {
  url: string;
  server: Server;
}

const apps: LiveApp[] = [];

function record(overrides: Partial<VerifiedQuoteRecord> & { id: string }): VerifiedQuoteRecord {
  const text = overrides.text ?? 'The proof-of-work chain is a solution to the Byzantine generals problem.';
  return {
    kind: 'post',
    sourceLabel: 'Forum post',
    title: 'Thread title',
    date: '2010-01-01T00:00:00Z',
    url: 'https://satoshi.nakamotoinstitute.org/posts/bitcointalk/1/',
    text,
    chars: text.length,
    ...overrides,
  };
}

const RECORDS = [
  record({
    id: 'whitepaper-3',
    kind: 'whitepaper',
    sourceLabel: 'Bitcoin Whitepaper',
    title: 'Bitcoin Whitepaper — 3. Timestamp Server',
    text: 'The solution we propose begins with a timestamp server. A timestamp server works by taking a hash.',
  }),
  record({
    id: 'quote-0',
    kind: 'quote',
    sourceLabel: 'Curated quote',
    title: 'Quoted remark',
    date: '2010-12-11',
    text: "It would have been nice to get this attention in any other context. WikiLeaks has kicked the hornet's nest.",
  }),
  record({
    id: 'post-bitcointalk-2',
    date: '2010-07-29T02:00:38Z',
    text: "If you don't believe me or don't get it, I don't have time to try to convince you, sorry.",
  }),
  record({
    id: 'email-private-hearn-5-4',
    kind: 'email',
    sourceLabel: 'Email to Mike Hearn',
    date: '2011-04-26T00:00:00Z',
    text: "I've moved on to other things. It's in good hands with Gavin and everyone.",
  }),
];

const MANY = Array.from({ length: 40 }, (_unused, i) =>
  record({
    id: `quote-${i}`,
    kind: 'quote',
    sourceLabel: 'Curated quote',
    date: `2010-01-${String((i % 28) + 1).padStart(2, '0')}`,
    text: `Curated remark number ${i} about the timestamp server and proof-of-work.`,
  }),
);

async function startApp(
  records: VerifiedQuoteRecord[] = RECORDS,
  opts?: { rateLimitPerMin?: number },
): Promise<LiveApp> {
  const app = express();
  app.use('/api/quotes', createQuotesRouter(new SatoshiQuoteIndex(records), opts));

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no port');
  const live: LiveApp = { url: `http://127.0.0.1:${addr.port}`, server };
  apps.push(live);
  return live;
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => new Promise<void>((resolve) => a.server.close(() => resolve()))));
});

interface QuotesBody {
  total: number;
  hasMore: boolean;
  items: Array<Record<string, unknown>>;
}

describe('GET /api/quotes', () => {
  it('returns the default page with no parameters', async () => {
    const { url } = await startApp();
    const res = await fetch(`${url}/api/quotes`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as QuotesBody;
    expect(body.total).toBe(RECORDS.length);
    expect(body.hasMore).toBe(false);
    expect(body.items).toHaveLength(RECORDS.length);
    expect(body.items[0]).toMatchObject({
      id: 'quote-0',
      kind: 'quote',
      sourceLabel: 'Curated quote',
    });
    expect(typeof body.items[0]?.excerpt).toBe('string');
    expect(typeof body.items[0]?.chars).toBe('number');
  });

  it('defaults to a limit of 15 items', async () => {
    const { url } = await startApp(MANY);
    const body = (await (await fetch(`${url}/api/quotes`)).json()) as QuotesBody;
    expect(body.items).toHaveLength(15);
    expect(body.total).toBe(40);
    expect(body.hasMore).toBe(true);
  });

  it('filters by kind and searches the query', async () => {
    const { url } = await startApp();
    const res = await fetch(`${url}/api/quotes?q=timestamp&kind=whitepaper&limit=5&offset=0`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as QuotesBody;
    expect(body.total).toBe(1);
    expect(body.items[0]?.id).toBe('whitepaper-3');
  });

  it('honours limit and offset', async () => {
    const { url } = await startApp(MANY);
    const body = (await (await fetch(`${url}/api/quotes?limit=5&offset=35`)).json()) as QuotesBody;
    expect(body.items).toHaveLength(5);
    expect(body.total).toBe(40);
    expect(body.hasMore).toBe(false);
  });

  it('trims the query before searching', async () => {
    const { url } = await startApp();
    const body = (await (await fetch(`${url}/api/quotes?q=%20%20hornet%27s%20nest%20%20`)).json()) as QuotesBody;
    expect(body.items[0]?.id).toBe('quote-0');
  });

  it('treats an empty q as a browse request', async () => {
    const { url } = await startApp();
    const body = (await (await fetch(`${url}/api/quotes?q=`)).json()) as QuotesBody;
    expect(body.total).toBe(RECORDS.length);
  });

  it('returns an empty page when nothing matches', async () => {
    const { url } = await startApp();
    const res = await fetch(`${url}/api/quotes?q=zzzzqqq`);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ total: 0, hasMore: false, items: [] });
  });

  it('sets the draft-8 rate limit headers', async () => {
    const { url } = await startApp();
    const res = await fetch(`${url}/api/quotes`);
    expect(res.headers.get('ratelimit-policy') ?? res.headers.get('ratelimit')).toBeTruthy();
    expect(res.headers.get('x-ratelimit-limit')).toBeNull();
  });
});

describe('GET /api/quotes — validation', () => {
  const badQueries = [
    'kind=bogus',
    'limit=99',
    'limit=0',
    'offset=-1',
    'offset=1001',
    'limit=abc',
    `q=${'x'.repeat(201)}`,
    'limit=1&limit=2',
    'q=a&q=b',
    'kind=all&kind=quote',
    'limit=',
  ];

  it.each(badQueries)('rejects ?%s with a 400 QUOTES_BAD_INPUT', async (query) => {
    const { url } = await startApp();
    const res = await fetch(`${url}/api/quotes?${query}`);
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({
      error: { code: 'QUOTES_BAD_INPUT', message: 'Invalid quote search parameters.' },
    });
  });

  it('accepts the boundary values', async () => {
    const { url } = await startApp(MANY);
    for (const query of ['limit=1', 'limit=30', 'offset=0', 'offset=1000', `q=${'x'.repeat(200)}`]) {
      const res = await fetch(`${url}/api/quotes?${query}`);
      expect(res.status, query).toBe(200);
    }
  });
});

describe('GET /api/quotes — rate limiting', () => {
  it('returns 429 RATE_LIMITED once the per-minute limit is passed', async () => {
    const { url } = await startApp(RECORDS, { rateLimitPerMin: 2 });
    expect((await fetch(`${url}/api/quotes`)).status).toBe(200);
    expect((await fetch(`${url}/api/quotes`)).status).toBe(200);
    const limited = await fetch(`${url}/api/quotes`);
    expect(limited.status).toBe(429);
    await expect(limited.json()).resolves.toEqual({
      error: { code: 'RATE_LIMITED', message: 'Too many quote searches. Please wait a moment.' },
    });
  });

  it('counts rejected requests against the limiter', async () => {
    const { url } = await startApp(RECORDS, { rateLimitPerMin: 1 });
    expect((await fetch(`${url}/api/quotes?kind=bogus`)).status).toBe(400);
    expect((await fetch(`${url}/api/quotes`)).status).toBe(429);
  });

  it('defaults to 90 requests per minute', async () => {
    const { url } = await startApp();
    const res = await fetch(`${url}/api/quotes`);
    const policy = res.headers.get('ratelimit-policy') ?? res.headers.get('ratelimit') ?? '';
    expect(policy).toContain('90');
  });
});

describe('GET /api/quotes — privacy', () => {
  it('never logs the search query', async () => {
    const { url } = await startApp();
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => undefined),
    );
    try {
      await fetch(`${url}/api/quotes?q=supersecretquery`);
      await fetch(`${url}/api/quotes?q=anothersecret`);
      const logged = spies.flatMap((spy) => spy.mock.calls.map((call) => call.map(String).join(' '))).join('\n');
      expect(logged).not.toContain('supersecretquery');
      expect(logged).not.toContain('anothersecret');
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});
