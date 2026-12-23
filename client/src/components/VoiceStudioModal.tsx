/**
 * Voice Studio: a single dialog for turning text into paid speech.
 *
 * The state machine is deliberately flat — `compose → quoting → confirm → paying →
 * synthesising → ready` — with confirmation rendered inline rather than in a second dialog,
 * so a visitor never has two overlays competing for focus over a payment.
 *
 * Two safety rules shape the code:
 *  - Once money is in flight (`paying`, `synthesising`) the dialog cannot be dismissed by
 *    backdrop, Escape, or the close button, because abandoning the request mid-payment
 *    leaves the visitor unsure whether they were charged.
 *  - Nothing is ever truncated to fit the character cap. Text over the cap is reported and
 *    submission is refused; silently dropping the tail of someone's text after they paid
 *    for the rest would be worse than refusing.
 */

import { useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import '../features.css';
import '../voiceStudio.css';
import { formatQuoteDate, type SatoshiQuoteItem } from '../lib/quotes';
import {
  describeTtsError,
  getTtsStatus,
  payAndSpeak,
  refreshTtsStatus,
  requestQuote,
  subscribeTtsStatus,
  type TtsFriendlyError,
  type TtsQuote,
  type TtsStatus,
} from '../lib/tts';
import {
  MIN_BILLED_CHARS,
  estimateTtsSatoshis,
  formatEstimatedLength,
  formatSats,
  formatUsd,
  sanitizeTtsText,
} from '../lib/ttsText';
import { TTS_VOICE_DISCLOSURE, TTS_VOICE_LABEL } from '../lib/ttsVoice';
import {
  loadVoiceHistory,
  removeVoiceClip,
  saveVoiceClip,
  type VoiceClip,
} from '../lib/voiceHistory';
import { CloseIcon, ExternalLinkIcon } from './icons';
import { ReadAloudPlayer } from './ReadAloudPlayer';
import { VoiceHistoryList } from './VoiceHistoryList';
import { VoiceQuoteBrowser } from './VoiceQuoteBrowser';

interface Props {
  open: boolean;
  onClose: () => void;
  returnFocusRef: RefObject<HTMLElement | null>;
}

type Phase = 'compose' | 'quoting' | 'confirm' | 'paying' | 'synthesising' | 'ready';
type Tab = 'text' | 'quotes' | 'recent';

interface LoadedQuote {
  /** Already sanitised by the server, so it is the exact string that will be billed. */
  text: string;
  sourceLabel: string;
  url: string;
  date: string;
}

interface ReadyClip {
  audioUrl: string;
  sourceLabel: string;
  snippet: string;
  chars: number;
}

const FOCUSABLE = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

/** A source label is a badge caption; the history store refuses anything longer than this. */
const MAX_SOURCE_LABEL_CHARS = 60;

const KEEP_OPEN_NOTE = 'Please keep this window open until your payment and audio complete.';

function clampLabel(label: string): string {
  const trimmed = label.trim();
  if (trimmed.length === 0) return 'Custom text';
  if (trimmed.length <= MAX_SOURCE_LABEL_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_SOURCE_LABEL_CHARS - 1)}…`;
}

function unavailableCopy(status: TtsStatus | null): { title: string; body: string } {
  if (status === null) {
    return {
      title: 'Voice is unavailable',
      body: 'We could not reach the voice service. Please try again in a moment.',
    };
  }
  if (status.reason === 'credit-exhausted') {
    return {
      title: 'Voice is temporarily unavailable',
      body: 'The voice credits are exhausted. Please try again later.',
    };
  }
  if (status.reason === 'low-balance') {
    return {
      title: 'Voice is temporarily unavailable',
      body: 'The voice service is not accepting payments right now. Please try again later.',
    };
  }
  return {
    title: 'Voice is unavailable',
    body: 'Voice synthesis is not available right now. Please try again later.',
  };
}

export function VoiceStudioModal({ open, onClose, returnFocusRef }: Props) {
  const titleId = useId();
  const subtitleId = useId();
  const metricsId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  /** True only when a press began on the backdrop, so a drag out of the panel cannot close it. */
  const backdropPressRef = useRef(false);
  /** The confirm or ready region, focused on entry so keyboard focus never falls to <body>. */
  const stageRef = useRef<HTMLDivElement>(null);
  const previousPhaseRef = useRef<Phase>('compose');

  const [status, setStatus] = useState<TtsStatus | null>(null);
  const [statusSettled, setStatusSettled] = useState(false);

  const [phase, setPhase] = useState<Phase>('compose');
  const [tab, setTab] = useState<Tab>('text');
  const [rawText, setRawText] = useState('');
  const [loadedQuote, setLoadedQuote] = useState<LoadedQuote | null>(null);

  const [lockedText, setLockedText] = useState('');
  const [lockedSourceLabel, setLockedSourceLabel] = useState('Custom text');
  const [quote, setQuote] = useState<TtsQuote | null>(null);
  const [quoteExpired, setQuoteExpired] = useState(false);
  const [readyClip, setReadyClip] = useState<ReadyClip | null>(null);
  const [error, setError] = useState<TtsFriendlyError | null>(null);
  /** True once the wallet has had long enough to answer, so a stuck prompt can be escaped. */
  const [walletSlow, setWalletSlow] = useState(false);

  const [clips, setClips] = useState<VoiceClip[]>([]);
  const [activeClipId, setActiveClipId] = useState<string | null>(null);

  /**
   * Bumped whenever `open` changes. An awaited result compares against it, so a quote that
   * lands after the dialog was closed is discarded instead of overwriting a fresh session.
   */
  const sessionRef = useRef(0);
  const busyRef = useRef(false);
  const lockedRef = useRef(false);
  /** False once unmounted, so a payment that lands late does not touch a dead component. */
  const mountedRef = useRef(true);
  /** Held in a ref so a new `onClose` identity from the parent cannot re-run the dialog effect. */
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const locked = phase === 'paying' || phase === 'synthesising';
  lockedRef.current = locked;
  const sanitised = useMemo(() => sanitizeTtsText(rawText), [rawText]);
  const available = status?.enabled === true;

  // Status is cached for the page lifetime by the lib, so this is one fetch plus updates.
  useEffect(() => {
    let alive = true;
    void getTtsStatus().then((next) => {
      if (!alive) return;
      setStatus(next);
      setStatusSettled(true);
    });
    const unsubscribe = subscribeTtsStatus((next) => {
      if (!alive) return;
      setStatus(next);
      setStatusSettled(true);
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, []);

  // A late payment result must not set state on an unmounted component.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // The wallet prompt can be dismissed, ignored, or never appear at all. After a few seconds
  // of silence we offer a way out rather than leaving the dialog locked forever.
  useEffect(() => {
    if (!open || phase !== 'paying') {
      setWalletSlow(false);
      return;
    }
    setWalletSlow(false);
    const timer = window.setTimeout(() => setWalletSlow(true), 8_000);
    return () => window.clearTimeout(timer);
  }, [phase, open]);

  // Open/close plumbing: scroll lock, focus trap, Escape, and focus restoration. Keyed on
  // `open` alone — re-running it on every parent render would steal focus and reset the
  // saved scroll position mid-edit.
  useEffect(() => {
    sessionRef.current += 1;
    busyRef.current = false;
    if (!open) return;

    const panel = panelRef.current;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    // Focus the dialog itself rather than the textarea: opening a keyboard on a phone the
    // moment the sheet appears hides half of it.
    panel?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        // Escape is a dismissal like any other: refused while money is in flight.
        if (!lockedRef.current) onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab' || !panel) return;
      const nodes = [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
        (el) => !el.hasAttribute('disabled') && el.tabIndex !== -1,
      );
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = previousOverflow;
      returnFocusRef.current?.focus();
    };
  }, [open, returnFocusRef]);

  // A fresh session starts at the top with no player running.
  useEffect(() => {
    if (!open) return;
    setPhase('compose');
    setTab('text');
    setError(null);
    setQuote(null);
    setQuoteExpired(false);
    setReadyClip(null);
    setActiveClipId(null);
    setClips(loadVoiceHistory());
  }, [open]);

  // The price is only good for ten minutes; on the confirm step that must be visible.
  useEffect(() => {
    if (phase !== 'confirm' || !quote) {
      setQuoteExpired(false);
      return;
    }
    const remaining = quote.expiresAt - Date.now();
    if (remaining <= 0) {
      setQuoteExpired(true);
      return;
    }
    setQuoteExpired(false);
    const timer = window.setTimeout(() => setQuoteExpired(true), remaining);
    return () => window.clearTimeout(timer);
  }, [phase, quote]);

  // A price is only worth showing while voice is purchasable. If the service reports itself
  // disabled while the confirm step is open, the quote is dropped rather than left sitting
  // under a Confirm button that cannot succeed.
  useEffect(() => {
    if (!statusSettled || status?.enabled === true) return;
    // Never touch an in-flight payment: the quote it is using is already held in the closure.
    if (lockedRef.current) return;
    setPhase((current) => (current === 'confirm' || current === 'quoting' ? 'compose' : current));
    setQuote(null);
    setQuoteExpired(false);
  }, [status, statusSettled]);

  // When synthesis is switched off the only reachable view is the clips already paid for, so
  // the other tabs are not offered at all rather than shown as dead buttons.
  const tabs: Array<{ id: Tab; label: string }> = available
    ? [
        { id: 'text', label: 'Text' },
        { id: 'quotes', label: 'Satoshi Quotes' },
        ...(clips.length > 0 ? [{ id: 'recent' as const, label: `Recent (${clips.length})` }] : []),
      ]
    : clips.length > 0
      ? [{ id: 'recent', label: `Recent (${clips.length})` }]
      : [];
  const activeTab: Tab =
    !available && clips.length > 0 ? 'recent' : tab === 'recent' && clips.length === 0 ? 'text' : tab;

  useEffect(() => {
    if (tab === 'recent' && clips.length === 0) setTab('text');
    if (tab !== 'recent') setActiveClipId(null);
  }, [tab, clips.length]);

  /**
   * Moving between stages replaces the whole body, so whatever had focus is unmounted and
   * focus falls back to `<body>` — outside the dialog and outside the trap. Each stage that
   * replaces the editor takes focus on arrival instead.
   */
  useEffect(() => {
    const previous = previousPhaseRef.current;
    previousPhaseRef.current = phase;
    if (previous === phase) return;
    if (phase === 'confirm' || phase === 'ready') {
      stageRef.current?.focus();
    } else if (phase === 'quoting' || phase === 'paying' || phase === 'synthesising') {
      // The panel is the only stable node left; focus it so the trap and screen readers
      // stay inside the dialog while the request is in flight.
      panelRef.current?.focus();
    } else if (phase === 'compose' && (previous === 'confirm' || previous === 'ready')) {
      textareaRef.current?.focus();
    }
  }, [phase]);

  if (!open) return null;

  const maxChars = status?.maxChars ?? 0;
  const overLimit = status !== null && sanitised.length > status.maxChars;
  const withinLimit = status !== null && sanitised.length > 0 && !overLimit;
  const underMinimum = withinLimit && sanitised.length < MIN_BILLED_CHARS;
  const estSats = status !== null && withinLimit ? estimateTtsSatoshis(sanitised.length, status.bsvUsd) : 0;
  const estUsd = status !== null && withinLimit ? formatUsd(estSats, status.bsvUsd) : '';

  const isOriginal = loadedQuote !== null && sanitised === loadedQuote.text;
  const canRequestPrice = available && status !== null && withinLimit;
  // Tabs only appear once voice is known to be purchasable, or when there are paid clips to
  // replay — a clip already paid for must stay reachable even if synthesis is switched off.
  const showTabs = phase === 'compose' && (available || clips.length > 0);

  const dismiss = () => {
    if (lockedRef.current) return;
    onClose();
  };

  const clearError = () => setError(null);

  const sourceLabelForCurrentText = (): string => {
    if (!loadedQuote) return 'Custom text';
    if (isOriginal) return clampLabel(loadedQuote.sourceLabel);
    return clampLabel(`Excerpt · ${loadedQuote.sourceLabel}`);
  };

  const requestPrice = async (chars: number) => {
    if (busyRef.current) return;
    busyRef.current = true;
    const session = sessionRef.current;
    setError(null);
    setQuote(null);
    setQuoteExpired(false);
    setPhase('quoting');
    try {
      const next = await requestQuote(chars);
      if (session !== sessionRef.current) return;
      setQuote(next);
      setPhase('confirm');
    } catch (err) {
      if (session !== sessionRef.current) return;
      setError(describeTtsError(err));
      setQuote(null);
      setPhase('compose');
    } finally {
      if (session === sessionRef.current) busyRef.current = false;
    }
  };

  const beginQuote = () => {
    if (!canRequestPrice || busyRef.current) return;
    const frozen = sanitised;
    setLockedText(frozen);
    setLockedSourceLabel(sourceLabelForCurrentText());
    void requestPrice(frozen.length);
  };

  const refreshPrice = () => {
    if (busyRef.current || lockedText.length === 0) return;
    void requestPrice(lockedText.length);
  };

  const backToEdit = () => {
    if (lockedRef.current) return;
    setQuote(null);
    setQuoteExpired(false);
    setError(null);
    setPhase('compose');
  };

  /**
   * Escape hatch for a wallet that never answers. The payment request itself cannot be
   * aborted — a BRC-100 wallet may already have broadcast — so this only stops the dialog
   * waiting. Bumping the session means the eventual result is ignored by the UI, and the
   * clip is still saved to Recent by `confirmPay` if the payment does complete.
   */
  const cancelPaying = () => {
    sessionRef.current += 1;
    busyRef.current = false;
    setQuote(null);
    setQuoteExpired(false);
    setWalletSlow(false);
    setError({
      message:
        'Stopped waiting for your wallet. If you already approved the payment, your audio will still appear under Recent once it completes.',
      refunded: false,
    });
    setPhase('compose');
  };

  const confirmPay = async () => {
    if (!quote || busyRef.current || quoteExpired) return;
    busyRef.current = true;
    const session = sessionRef.current;
    const currentQuote = quote;
    setError(null);
    setPhase('paying');
    try {
      const result = await payAndSpeak(lockedText, currentQuote, (next) => {
        if (session === sessionRef.current) setPhase(next);
      });
      // Record the purchase even if this dialog was torn down mid-payment: the visitor paid
      // for the audio, and losing the history entry would mean paying again to replay it.
      const nextClips = saveVoiceClip({
        purchaseId: result.purchaseId,
        audioUrl: result.audioUrl,
        snippet: lockedText,
        sourceLabel: lockedSourceLabel,
        chars: lockedText.length,
        durationSeconds: result.durationSeconds,
      });
      // The visitor may have cancelled waiting for the wallet, in which case this session is
      // stale — but they still paid, so the Recent count must update in the open dialog too.
      if (mountedRef.current) setClips(nextClips);
      if (session !== sessionRef.current) return;
      setReadyClip({
        audioUrl: result.audioUrl,
        sourceLabel: lockedSourceLabel,
        snippet: lockedText,
        chars: lockedText.length,
      });
      setQuote(null);
      setPhase('ready');
    } catch (err) {
      if (session !== sessionRef.current) return;
      setError(describeTtsError(err));
      setQuote(null);
      setPhase('compose');
    } finally {
      if (session === sessionRef.current) busyRef.current = false;
    }
  };

  const selectQuote = (item: SatoshiQuoteItem) => {
    setLoadedQuote({
      text: item.text,
      sourceLabel: item.sourceLabel,
      url: item.url,
      date: formatQuoteDate(item.date),
    });
    setRawText(item.text);
    setTab('text');
    setError(null);
    // The card that was just activated is about to unmount, so focus is moved by hand.
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const clearQuote = () => {
    setLoadedQuote(null);
    setRawText('');
    textareaRef.current?.focus();
  };

  const restoreOriginal = () => {
    if (!loadedQuote) return;
    setRawText(loadedQuote.text);
    textareaRef.current?.focus();
  };

  const clearText = () => {
    setRawText('');
    textareaRef.current?.focus();
  };

  const synthesiseAnother = () => {
    setReadyClip(null);
    setQuote(null);
    setError(null);
    setTab('text');
    setPhase('compose');
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const viewRecent = () => {
    setReadyClip(null);
    setTab('recent');
    setPhase('compose');
  };

  const removeClip = (id: string) => {
    setClips(removeVoiceClip(id));
    setActiveClipId((current) => (current === id ? null : current));
  };

  const liveMessage =
    phase === 'quoting'
      ? 'Getting a price…'
      : phase === 'confirm'
        ? 'Price ready. Review the details and confirm payment.'
        : phase === 'paying'
          ? 'Check your wallet…'
          : phase === 'synthesising'
            ? 'Synthesising audio…'
            : phase === 'ready'
              ? 'Audio ready. It is playing now.'
              : '';

  // The disclosure appears wherever a payment can be made — the editor, the confirm step, and
  // the in-flight stages. It is omitted on the browse and Recent views, and on `ready`, where
  // `<ReadAloudPlayer />` carries its own label.
  const disclosureVisible =
    phase === 'confirm' || phase === 'quoting' || phase === 'paying' || phase === 'synthesising'
      ? true
      : phase === 'compose' && available && activeTab === 'text';
  const footerActions =
    phase === 'compose'
      ? available && activeTab === 'text'
      : phase === 'confirm' || phase === 'ready';
  const showFooter = disclosureVisible || footerActions;
  const unavailable = !available && statusSettled;
  const unavailableNotice = unavailable ? unavailableCopy(status) : null;

  return (
    <div
      className="voice-modal-overlay"
      // Only a press that both starts and ends on the backdrop dismisses. Otherwise selecting
      // text in the textarea and releasing outside would close the dialog mid-edit.
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) backdropPressRef.current = true;
      }}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        if (!backdropPressRef.current) return;
        backdropPressRef.current = false;
        dismiss();
      }}
      role="presentation"
    >
      <div
        ref={panelRef}
        className="voice-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={subtitleId}
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="voice-modal-header">
          <div className="voice-modal-heading">
            <h2 id={titleId} className="voice-modal-title">
              Satoshi Voice
            </h2>
            <p id={subtitleId} className="voice-modal-subtitle">
              Paste your own text or pick a verified Satoshi Nakamoto quote
            </p>
          </div>
          <button
            type="button"
            className="icon-btn voice-modal-close"
            onClick={dismiss}
            disabled={locked}
            aria-label="Close voice studio"
            title={locked ? 'Please wait for the payment to finish' : 'Close'}
          >
            <CloseIcon size={18} />
          </button>

          {showTabs && tabs.length > 1 && (
            <div className="voice-tabs" role="group" aria-label="Voice studio views">
              {tabs.map((entry) => (
                <button
                  key={entry.id}
                  type="button"
                  className="voice-tab"
                  aria-pressed={activeTab === entry.id}
                  onClick={() => setTab(entry.id)}
                >
                  {entry.label}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="voice-modal-body">
          <div className="visually-hidden" aria-live="polite" aria-atomic="true">
            {liveMessage}
          </div>

          {error && (
            <div className="voice-error" role="alert">
              <div className="voice-error-body">
                <p className="voice-error-title">Could not finish that reading</p>
                <p className="voice-error-text">{error.message}</p>
                {error.refunded && (
                  <span className="voice-error-refund">
                    Refund sent — check your wallet in a few seconds
                  </span>
                )}
                {error.refundTxid && (
                  <p className="voice-error-txid">Refund transaction: {error.refundTxid}</p>
                )}
              </div>
              <button
                type="button"
                className="icon-btn voice-error-dismiss"
                onClick={clearError}
                aria-label="Dismiss error"
                title="Dismiss"
              >
                <CloseIcon size={14} />
              </button>
            </div>
          )}

          {!statusSettled && (
            <p className="voice-state" role="status">
              Checking voice availability…
            </p>
          )}

          {unavailableNotice && phase === 'compose' && activeTab !== 'recent' && (
            <div className="voice-unavailable">
              <p className="voice-unavailable-title">{unavailableNotice.title}</p>
              <p className="voice-unavailable-body">{unavailableNotice.body}</p>
              <button
                type="button"
                className="voice-secondary"
                onClick={() => {
                  setStatusSettled(false);
                  void refreshTtsStatus().then((next) => {
                    setStatus(next);
                    setStatusSettled(true);
                  });
                }}
              >
                Try again
              </button>
            </div>
          )}

          {available && status !== null && phase === 'compose' && activeTab === 'text' && (
            <>
              {loadedQuote && (
                <div className="voice-provenance">
                  <p className="voice-provenance-text">
                    {isOriginal ? (
                      <>
                        Verified Satoshi Nakamoto · {loadedQuote.sourceLabel}
                        {loadedQuote.date !== '' ? ` · ${loadedQuote.date}` : ''}
                      </>
                    ) : (
                      <>Edited excerpt from Satoshi Nakamoto · {loadedQuote.sourceLabel}</>
                    )}
                  </p>
                  <div className="voice-provenance-actions">
                    {isOriginal ? (
                      <a
                        className="voice-provenance-link"
                        href={loadedQuote.url}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        <ExternalLinkIcon size={13} />
                        View source
                      </a>
                    ) : (
                      <button type="button" className="voice-provenance-btn" onClick={restoreOriginal}>
                        Restore original
                      </button>
                    )}
                    <button type="button" className="voice-provenance-btn" onClick={clearQuote}>
                      Clear
                    </button>
                  </div>
                </div>
              )}

              <textarea
                ref={textareaRef}
                className="voice-textarea"
                rows={7}
                value={rawText}
                onChange={(event) => setRawText(event.target.value)}
                aria-label="Text to read aloud"
                aria-describedby={metricsId}
                placeholder="Paste or type text to read aloud, or pick a verified Satoshi quote…"
                spellCheck
              />

              {rawText === '' ? (
                <div className="voice-helper">
                  <button
                    type="button"
                    className="voice-helper-browse"
                    onClick={() => setTab('quotes')}
                  >
                    Browse Satoshi quotes →
                  </button>
                </div>
              ) : (
                <div className="voice-helper">
                  <button type="button" className="voice-ghost" onClick={clearText}>
                    Clear text
                  </button>
                </div>
              )}

              <div className="voice-metrics" id={metricsId}>
                <span className={`voice-metric${overLimit ? ' voice-metric--warn' : ''}`}>
                  {sanitised.length.toLocaleString('en-GB')} / {maxChars.toLocaleString('en-GB')}{' '}
                  chars
                </span>
                {overLimit && (
                  <span className="voice-metric voice-metric--warn">
                    Trim by {(sanitised.length - status.maxChars).toLocaleString('en-GB')}{' '}
                    characters to synthesise
                  </span>
                )}
                {withinLimit && estSats > 0 && (
                  <>
                    <span className="voice-metric">~{formatSats(estSats)} sats</span>
                    {estUsd !== '' && <span className="voice-metric voice-metric--muted">{estUsd}</span>}
                    <span className="voice-metric voice-metric--muted">
                      {formatEstimatedLength(sanitised.length, status.estimatedSecondsPerThousandChars)}
                    </span>
                  </>
                )}
                {underMinimum && (
                  <span className="voice-metric voice-metric--muted">
                    ({MIN_BILLED_CHARS}-char minimum)
                  </span>
                )}
              </div>
            </>
          )}

          {available && status !== null && phase === 'compose' && activeTab === 'quotes' && (
            <VoiceQuoteBrowser
              bsvUsd={status.bsvUsd}
              maxChars={status.maxChars}
              onSelectQuote={selectQuote}
            />
          )}

          {phase === 'compose' && activeTab === 'recent' && (
            <>
              {unavailable && (
                <p className="voice-state voice-state--notice">
                  Voice synthesis is unavailable right now, so only your saved clips can be
                  replayed.
                </p>
              )}
              <VoiceHistoryList
                clips={clips}
                activeClipId={activeClipId}
                onSelectClip={setActiveClipId}
                onRemoveClip={removeClip}
              />
            </>
          )}

          {phase === 'quoting' && (
            <div className="voice-inflight" role="status">
              <span className="voice-spinner" aria-hidden="true" />
              <p className="voice-inflight-title">Getting a price…</p>
            </div>
          )}

          {phase === 'paying' && (
            <div className="voice-inflight" role="status">
              <span className="voice-spinner" aria-hidden="true" />
              <p className="voice-inflight-title">Check your wallet…</p>
              <p className="voice-inflight-note">{KEEP_OPEN_NOTE}</p>
              {walletSlow && (
                <button
                  type="button"
                  className="voice-secondary voice-inflight-cancel"
                  onClick={cancelPaying}
                >
                  No wallet prompt? Cancel
                </button>
              )}
            </div>
          )}

          {phase === 'synthesising' && (
            <div className="voice-inflight" role="status">
              <span className="voice-spinner" aria-hidden="true" />
              <p className="voice-inflight-title">Synthesising audio…</p>
              <p className="voice-inflight-note">{KEEP_OPEN_NOTE}</p>
            </div>
          )}

          {phase === 'confirm' && quote && status !== null && (
            <div
              className="voice-confirm"
              ref={stageRef}
              role="group"
              tabIndex={-1}
              aria-label="Payment confirmation"
            >
              <dl className="voice-confirm-details">
                <div className="voice-confirm-row">
                  <dt>Purchase</dt>
                  <dd>Text-to-speech transcription</dd>
                </div>
                <div className="voice-confirm-row">
                  <dt>Source</dt>
                  <dd>{lockedSourceLabel}</dd>
                </div>
                <div className="voice-confirm-row">
                  <dt>Characters</dt>
                  <dd>{quote.chars.toLocaleString('en-GB')}</dd>
                </div>
                <div className="voice-confirm-row">
                  <dt>Estimated length</dt>
                  <dd>
                    {formatEstimatedLength(quote.chars, status.estimatedSecondsPerThousandChars)}
                  </dd>
                </div>
                <div className="voice-confirm-row">
                  <dt>Price</dt>
                  <dd>
                    {formatSats(quote.satoshis)} sats
                    {formatUsd(quote.satoshis, status.bsvUsd) !== '' && (
                      <span className="voice-confirm-usd">
                        {formatUsd(quote.satoshis, status.bsvUsd)}
                      </span>
                    )}
                  </dd>
                </div>
              </dl>
              {quoteExpired && (
                <p className="voice-expired" role="alert">
                  This quote has expired.
                </p>
              )}
              <p className="voice-confirm-note">
                Payment is taken from your BSV wallet (BRC-100). If we cannot generate the audio
                after payment, we refund the quoted amount to the same wallet immediately (minus a
                small miner fee). The refund should appear within a few seconds as a 0-conf
                transaction.
              </p>
            </div>
          )}

          {phase === 'ready' && readyClip && (
            <div
              className="voice-ready"
              ref={stageRef}
              role="group"
              tabIndex={-1}
              aria-label="Your audio is ready"
            >
              <div className="voice-ready-head">
                <span className="voice-quote-badge">{readyClip.sourceLabel}</span>
                <span className="voice-ready-chars">
                  {readyClip.chars.toLocaleString('en-GB')} chars
                </span>
              </div>
              <p className="voice-ready-snippet">{readyClip.snippet}</p>
              <ReadAloudPlayer src={readyClip.audioUrl} />
            </div>
          )}
        </div>

        {showFooter && (
          <div className="voice-modal-footer">
            {disclosureVisible && (
              <p className="voice-disclosure" role="note">
                <span className="read-aloud-voice-kicker">{TTS_VOICE_LABEL}</span>
                {TTS_VOICE_DISCLOSURE}
              </p>
            )}
            {phase === 'compose' && activeTab === 'text' && available && (
              <div className="voice-modal-actions">
                <button
                  type="button"
                  className="voice-primary"
                  onClick={beginQuote}
                  disabled={!canRequestPrice}
                >
                  Get price &amp; pay
                </button>
              </div>
            )}
            {phase === 'confirm' && (
              <div className="voice-modal-actions">
                <button type="button" className="voice-secondary" onClick={backToEdit}>
                  Back to edit
                </button>
                {quoteExpired ? (
                  <button type="button" className="voice-primary" onClick={refreshPrice}>
                    Refresh price
                  </button>
                ) : (
                  <button
                    type="button"
                    className="voice-primary"
                    onClick={() => void confirmPay()}
                  >
                    Confirm &amp; pay
                  </button>
                )}
              </div>
            )}
            {phase === 'ready' && (
              <div className="voice-modal-actions">
                <button type="button" className="voice-secondary" onClick={synthesiseAnother}>
                  Synthesise another
                </button>
                <button type="button" className="voice-primary" onClick={viewRecent}>
                  View recent ({clips.length})
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
