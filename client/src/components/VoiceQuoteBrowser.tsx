/**
 * Search and browse verified Satoshi Nakamoto writings for the Voice Studio.
 *
 * Two things are deliberate here. The search is debounced and every new search aborts the
 * previous request, because a visitor typing a phrase would otherwise race several
 * responses and the slowest one would win. And a quote longer than the synthesis cap is
 * still offered: the excerpt is loaded into the editor, where it can be trimmed, rather
 * than hidden — a long forum post is often exactly what someone wants to hear the start of.
 */

import { useEffect, useId, useRef, useState } from 'react';
import {
  fetchQuotes,
  formatQuoteDate,
  type QuoteKindFilter,
  type SatoshiQuoteItem,
} from '../lib/quotes';
import { estimateTtsSatoshis, formatSats } from '../lib/ttsText';
import { CloseIcon, ExternalLinkIcon, SearchIcon } from './icons';

interface Props {
  bsvUsd: number;
  maxChars: number;
  onSelectQuote: (item: SatoshiQuoteItem) => void;
}

const PAGE_SIZE = 15;
const DEBOUNCE_MS = 250;

const FILTERS: ReadonlyArray<{ id: QuoteKindFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'quote', label: 'Curated quotes' },
  { id: 'whitepaper', label: 'Whitepaper' },
  { id: 'post', label: 'Forum posts' },
  { id: 'email', label: 'Emails' },
];

const FALLBACK_ERROR = 'Could not load Satoshi quotes. Please try again.';

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function messageOf(err: unknown): string {
  if (err instanceof Error && err.message.length > 0) return err.message;
  return FALLBACK_ERROR;
}

export function VoiceQuoteBrowser({ bsvUsd, maxChars, onSelectQuote }: Props) {
  const listId = useId();

  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');
  const [kind, setKind] = useState<QuoteKindFilter>('all');

  const [items, setItems] = useState<SatoshiQuoteItem[]>([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryToken, setRetryToken] = useState(0);

  /** Increments for every new search so a late response can never overwrite a newer one. */
  const generationRef = useRef(0);
  /** How many rows the server has already returned for the current search. */
  const offsetRef = useRef(0);
  const moreAbortRef = useRef<AbortController | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Debounce typing; the first mount runs the search immediately because both are ''.
  useEffect(() => {
    if (query === debounced) return;
    const timer = window.setTimeout(() => setDebounced(query), DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [query, debounced]);

  // A fresh search replaces the list; only a new query, filter, or retry reaches this.
  useEffect(() => {
    const controller = new AbortController();
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    offsetRef.current = 0;
    moreAbortRef.current?.abort();
    moreAbortRef.current = null;

    setLoading(true);
    setLoadingMore(false);
    setError(null);

    fetchQuotes({ q: debounced, kind, limit: PAGE_SIZE, signal: controller.signal })
      .then((page) => {
        if (controller.signal.aborted || generation !== generationRef.current) return;
        offsetRef.current = page.items.length;
        setItems(page.items);
        setTotal(page.total);
        setHasMore(page.hasMore);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || generation !== generationRef.current) return;
        if (isAbortError(err)) return;
        offsetRef.current = 0;
        setItems([]);
        setTotal(0);
        setHasMore(false);
        setError(messageOf(err));
        setLoading(false);
      });

    return () => controller.abort();
  }, [debounced, kind, retryToken]);

  useEffect(() => () => moreAbortRef.current?.abort(), []);

  const chooseKind = (next: QuoteKindFilter) => {
    if (next === kind) return;
    setKind(next);
    // Take the text currently in the box rather than waiting out the debounce, so changing
    // a filter always reflects what the visitor can see they have typed.
    setDebounced(query);
  };

  const clearQuery = () => {
    setQuery('');
    setDebounced('');
    inputRef.current?.focus();
  };

  const loadMore = () => {
    if (loading || loadingMore || !hasMore) return;
    const generation = generationRef.current;
    const controller = new AbortController();
    moreAbortRef.current?.abort();
    moreAbortRef.current = controller;
    setLoadingMore(true);
    setError(null);

    fetchQuotes({
      q: debounced,
      kind,
      limit: PAGE_SIZE,
      offset: offsetRef.current,
      signal: controller.signal,
    })
      .then((page) => {
        if (controller.signal.aborted || generation !== generationRef.current) return;
        offsetRef.current += page.items.length;
        setItems((previous) => {
          // Ranking can shift between pages if the archive is rebuilt mid-session; an id
          // already on screen must not appear twice.
          const seen = new Set(previous.map((item) => item.id));
          return [...previous, ...page.items.filter((item) => !seen.has(item.id))];
        });
        setTotal(page.total);
        setHasMore(page.hasMore);
        setLoadingMore(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || generation !== generationRef.current) return;
        if (isAbortError(err)) return;
        setError(messageOf(err));
        setLoadingMore(false);
      });
  };

  const trimmedQuery = debounced.trim();
  const writingNoun = total === 1 ? 'writing' : 'writings';

  return (
    <div className="voice-quote-browser">
      <form
        className="voice-quote-search"
        role="search"
        onSubmit={(event) => {
          event.preventDefault();
          setDebounced(query);
        }}
      >
        <span className="voice-quote-search-icon" aria-hidden="true">
          <SearchIcon size={15} />
        </span>
        <input
          ref={inputRef}
          type="search"
          className="voice-quote-input"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search verified Satoshi writings"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="search"
          aria-label="Search verified Satoshi quotes"
          aria-controls={listId}
        />
        {query !== '' && (
          <button
            type="button"
            className="voice-quote-clear"
            onClick={clearQuery}
            aria-label="Clear search"
            title="Clear search"
          >
            <CloseIcon size={14} />
          </button>
        )}
      </form>

      <div className="voice-quote-filters" role="group" aria-label="Filter by source">
        {FILTERS.map((filter) => (
          <button
            key={filter.id}
            type="button"
            className="voice-quote-filter"
            aria-pressed={kind === filter.id}
            onClick={() => chooseKind(filter.id)}
          >
            {filter.label}
          </button>
        ))}
      </div>

      <div className="visually-hidden" aria-live="polite" aria-atomic="true">
        {loading
          ? 'Searching verified writings.'
          : error
            ? error
            : items.length === 0
              ? 'No results.'
              : `${items.length} of ${total} ${writingNoun} shown.`}
      </div>

      {error && (
        <div className="voice-error" role="alert">
          <div className="voice-error-body">
            <p className="voice-error-title">Could not load quotes</p>
            <p className="voice-error-text">{error}</p>
          </div>
          <button
            type="button"
            className="voice-retry"
            onClick={() => setRetryToken((token) => token + 1)}
          >
            Try again
          </button>
        </div>
      )}

      <div id={listId} aria-busy={loading || loadingMore}>
        {loading && (
          <p className="voice-state" role="status">
            Searching verified writings…
          </p>
        )}

        {!loading && !error && items.length > 0 && (
          <p className="voice-quote-summary">
            Showing {items.length.toLocaleString('en-GB')} of {total.toLocaleString('en-GB')}{' '}
            verified Satoshi {writingNoun}
          </p>
        )}

        {!loading && !error && items.length === 0 && (
          <p className="voice-state">
            {trimmedQuery === ''
              ? 'No verified Satoshi writings are available right now.'
              : `No verified Satoshi writings matched “${trimmedQuery}”.`}
          </p>
        )}

        {items.length > 0 && (
          <ul className="voice-quote-list">
            {items.map((item) => (
              <QuoteCard
                key={item.id}
                item={item}
                bsvUsd={bsvUsd}
                maxChars={maxChars}
                onSelectQuote={onSelectQuote}
              />
            ))}
          </ul>
        )}

        {hasMore && (
          <button
            type="button"
            className="voice-quote-more"
            onClick={loadMore}
            disabled={loadingMore}
          >
            {loadingMore ? 'Loading…' : 'Load more'}
          </button>
        )}
      </div>
    </div>
  );
}

interface CardProps {
  item: SatoshiQuoteItem;
  bsvUsd: number;
  maxChars: number;
  onSelectQuote: (item: SatoshiQuoteItem) => void;
}

function QuoteCard({ item, bsvUsd, maxChars, onSelectQuote }: CardProps) {
  const date = formatQuoteDate(item.date);
  const overLimit = maxChars > 0 && item.chars > maxChars;
  const estimate = bsvUsd > 0 ? estimateTtsSatoshis(item.chars, bsvUsd) : 0;
  // A curated quote's title is the archive's "Quoted remark" placeholder, so the excerpt
  // leads instead of repeating it as a heading.
  const showTitle = item.kind !== 'quote' && item.title.length > 0;

  return (
    <li className="voice-quote-card">
      <div className="voice-quote-card-head">
        <span className="voice-quote-badge">{item.sourceLabel}</span>
        {date !== '' && <span className="voice-quote-date">{date}</span>}
      </div>
      {showTitle && <p className="voice-quote-title">{item.title}</p>}
      <p className="voice-quote-excerpt">{item.excerpt}</p>
      <div className="voice-quote-foot">
        <span className="voice-quote-meta">
          <span>{item.chars.toLocaleString('en-GB')} chars</span>
          {estimate > 0 && <span>~{formatSats(estimate)} sats</span>}
          {overLimit && <span className="voice-quote-trim">Trim in editor</span>}
        </span>
        <span className="voice-quote-actions">
          <a
            className="voice-quote-source"
            href={item.url}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="View original source"
            title="View original source"
          >
            <ExternalLinkIcon size={13} />
          </a>
          <button
            type="button"
            className="voice-quote-use"
            onClick={() => onSelectQuote(item)}
            aria-label={`Use in voice: ${showTitle ? item.title : item.sourceLabel}`}
          >
            Use in voice
          </button>
        </span>
      </div>
    </li>
  );
}
