/**
 * Client for the public quote search API (`GET /api/quotes`).
 *
 * The response is validated here rather than trusted: every field is rendered in the UI
 * and `url` becomes an external link, so an item that is missing a string field or whose
 * URL is not `https://` is dropped instead of being shown or linked. Dropping a bad item
 * is preferred to failing the whole page — one malformed record should not hide the rest.
 */

export type QuoteKind = 'quote' | 'whitepaper' | 'post' | 'email';

export type QuoteKindFilter = 'all' | QuoteKind;

export interface SatoshiQuoteItem {
  id: string;
  kind: QuoteKind;
  sourceLabel: string;
  title: string;
  date: string;
  url: string;
  excerpt: string;
  text: string;
  chars: number;
}

export interface QuotesPage {
  total: number;
  hasMore: boolean;
  items: SatoshiQuoteItem[];
}

const QUOTE_KINDS: ReadonlySet<string> = new Set<QuoteKind>(['quote', 'whitepaper', 'post', 'email']);

const QUOTE_KIND_FILTERS: ReadonlySet<string> = new Set<QuoteKindFilter>([
  'all',
  'quote',
  'whitepaper',
  'post',
  'email',
]);

const DATE_FORMAT = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
});

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * A date-time with no zone designator. `new Date` reads that as local time, which would
 * shift the day once it is formatted in UTC, so it is read as UTC instead — the archive
 * is a UTC record throughout.
 */
const DATE_TIME_NO_ZONE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;

const FALLBACK_ERROR = 'Could not load Satoshi quotes. Please try again.';

const RATE_LIMITED_MESSAGE = 'Too many quote searches. Please wait a moment.';

/**
 * A short, human date for a quote. The archive stores two shapes — a bare calendar day
 * (`2010-12-11`, curated quotes) and a full timestamp (`2010-07-29T02:00:38Z`) — and both
 * are formatted in UTC, so a visitor west of Greenwich never sees yesterday's date on a
 * quote written today. Anything unparseable renders as an empty string so the row can
 * omit the element rather than show `Invalid Date`.
 */
export function formatQuoteDate(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '') return '';

  const dayOnly = DATE_ONLY.exec(trimmed);
  if (dayOnly) {
    const year = Number(dayOnly[1]);
    const month = Number(dayOnly[2]);
    const day = Number(dayOnly[3]);
    const utc = new Date(Date.UTC(year, month - 1, day));
    // Date.UTC rolls an impossible day over into the next month; reject instead.
    if (utc.getUTCFullYear() !== year || utc.getUTCMonth() !== month - 1 || utc.getUTCDate() !== day) {
      return '';
    }
    return DATE_FORMAT.format(utc);
  }

  // A zone-less timestamp is read as UTC; one with `Z` or an offset already carries its own.
  const parsed = new Date(DATE_TIME_NO_ZONE.test(trimmed) ? `${trimmed.replace(' ', 'T')}Z` : trimmed);
  if (Number.isNaN(parsed.getTime())) return '';
  return DATE_FORMAT.format(parsed);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

/** One validated result row, or `null` when any displayed field cannot be trusted. */
function parseItem(value: unknown): SatoshiQuoteItem | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;

  if (!isNonEmptyString(row.id)) return null;
  if (typeof row.kind !== 'string' || !QUOTE_KINDS.has(row.kind)) return null;
  if (!isNonEmptyString(row.sourceLabel)) return null;
  if (!isNonEmptyString(row.title)) return null;
  if (!isNonEmptyString(row.date)) return null;
  if (!isNonEmptyString(row.excerpt)) return null;
  if (!isNonEmptyString(row.text)) return null;
  if (!isHttpsUrl(row.url)) return null;
  if (typeof row.chars !== 'number' || !Number.isInteger(row.chars) || row.chars < 0) return null;

  return {
    id: row.id,
    kind: row.kind as QuoteKind,
    sourceLabel: row.sourceLabel,
    title: row.title,
    date: row.date,
    url: row.url,
    excerpt: row.excerpt,
    text: row.text,
    chars: row.chars,
  };
}

function parsePage(body: unknown): QuotesPage | null {
  if (!body || typeof body !== 'object') return null;
  const row = body as Record<string, unknown>;
  if (typeof row.total !== 'number' || !Number.isInteger(row.total) || row.total < 0) return null;
  if (typeof row.hasMore !== 'boolean') return null;
  if (!Array.isArray(row.items)) return null;

  const items: SatoshiQuoteItem[] = [];
  for (const entry of row.items) {
    const item = parseItem(entry);
    if (item) items.push(item);
  }
  return { total: row.total, hasMore: row.hasMore, items };
}

/** The server's own message for a failure, when it sent one we can show verbatim. */
async function errorMessageFrom(res: Response): Promise<string> {
  if (res.status === 429) return RATE_LIMITED_MESSAGE;
  try {
    const body = (await res.json()) as unknown;
    if (body && typeof body === 'object') {
      const error = (body as { error?: unknown }).error;
      if (error && typeof error === 'object') {
        const message = (error as { message?: unknown }).message;
        if (isNonEmptyString(message)) return message;
      }
    }
  } catch {
    // A non-JSON error body: fall through to the generic message.
  }
  return FALLBACK_ERROR;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

/**
 * Search or browse verified Satoshi quotes. An empty `q` browses the archive in its
 * natural order; a query ranks by relevance. `signal` aborts an in-flight search when the
 * visitor types again, and an abort is re-thrown unchanged so the caller can ignore it
 * rather than render it as a failure.
 */
export async function fetchQuotes(opts?: {
  q?: string;
  kind?: QuoteKindFilter;
  limit?: number;
  offset?: number;
  signal?: AbortSignal;
}): Promise<QuotesPage> {
  const params = new URLSearchParams();
  const query = opts?.q?.trim() ?? '';
  if (query !== '') params.set('q', query);
  const kind = opts?.kind;
  if (kind && kind !== 'all' && QUOTE_KIND_FILTERS.has(kind)) params.set('kind', kind);
  if (opts?.limit !== undefined) params.set('limit', String(opts.limit));
  if (opts?.offset !== undefined && opts.offset > 0) params.set('offset', String(opts.offset));

  const search = params.toString();
  const url = search === '' ? '/api/quotes' : `/api/quotes?${search}`;

  let res: Response;
  try {
    res = await fetch(url, opts?.signal ? { signal: opts.signal } : undefined);
  } catch (err) {
    if (isAbortError(err)) throw err;
    throw new Error(FALLBACK_ERROR);
  }

  if (!res.ok) throw new Error(await errorMessageFrom(res));

  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new Error(FALLBACK_ERROR);
  }

  const page = parsePage(body);
  if (!page) throw new Error(FALLBACK_ERROR);
  return page;
}
