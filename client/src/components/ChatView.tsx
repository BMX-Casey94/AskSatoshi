/**
 * The chat screen: slim header (history, home, new chat, theme), the message
 * column, and the composer docked at the bottom with the sleep banner beneath it.
 */

import { useEffect, useState } from 'react';
import type { AttachedImage, Depth, Message } from '../types';
import { AiNotice } from './AiNotice';
import { Composer } from './Composer';
import { CorpusStamp } from './CorpusStamp';
import { MessageList } from './MessageList';
import { SleepBanner } from './SleepBanner';
import { ThemeToggle } from './ThemeToggle';
import { VoiceNavButton } from './VoiceNavButton';
import { CloseIcon, DownloadIcon, HomeIcon, MenuIcon, PlusIcon } from './icons';

interface Props {
  messages: Message[];
  awaitingFirstToken: boolean;
  chatPhase: 'warming' | 'typing' | 'reviewing';
  sending: boolean;
  composerValue: string;
  onComposerChange: (v: string) => void;
  onSubmit: () => void;
  onStop: () => void;
  onRetry: (failedAssistantId: string) => void;
  asleep: boolean;
  retryAfter?: string;
  sleepLines?: string[];
  listening: boolean;
  speechSupported: boolean;
  onMicToggle: () => void;
  image: AttachedImage | null;
  imagePending?: boolean;
  /** Session-only object URLs keyed by user message id. Never persisted. */
  userImageUrls?: Readonly<Record<string, string>>;
  onAttach: (file: File) => void;
  onRemoveImage: () => void;
  theme: 'light' | 'dark';
  onThemeToggle: () => void;
  onOpenHistory: () => void;
  onNewChat: () => void;
  onExport: () => void;
  showStorageNotice: boolean;
  onDismissStorageNotice: () => void;
  onRate: (id: string, rating: 'up' | 'down') => void;
  onAsk: (question: string) => void;
  onGoDeeper: (question: string) => void;
  depth: Depth;
  onDepthChange: (depth: Depth) => void;
  corpusUpdated?: string;
  /** Opens the root-mounted Voice Studio dialog; absent when read-aloud is not wired. */
  onOpenVoice?: (trigger: HTMLButtonElement) => void;
}

export function ChatView(props: Props) {
  const [dockHidden, setDockHidden] = useState(false);
  const [composerFocused, setComposerFocused] = useState(false);

  // Keep the dock visible whenever the user is typing, sending, has an image attached, or focused.
  const effectiveDockHidden =
    dockHidden && !props.sending && !composerFocused && props.composerValue.length === 0 && !props.image;

  useEffect(() => {
    if (props.sending || props.composerValue.length > 0 || props.image) {
      setDockHidden(false);
    }
  }, [props.sending, props.composerValue, props.image]);

  return (
    <div className="chat">
      <header className="chat-header">
        <button type="button" className="icon-btn" onClick={props.onOpenHistory} aria-label="Open chat history">
          <MenuIcon size={18} />
        </button>
        <button
          type="button"
          className="icon-btn chat-home"
          onClick={props.onNewChat}
          aria-label="Back to home"
          title="Back to home"
        >
          <HomeIcon size={18} />
        </button>
        <div className="chat-header-actions">
          {props.onOpenVoice && <VoiceNavButton onOpen={props.onOpenVoice} />}
          {props.messages.length > 0 && (
            <button
              type="button"
              className="icon-btn"
              onClick={props.onExport}
              aria-label="Export chat as Markdown"
              title="Export chat as Markdown"
            >
              <DownloadIcon size={18} />
            </button>
          )}
          <button type="button" className="icon-btn" onClick={props.onNewChat} aria-label="New chat" title="New chat">
            <PlusIcon size={18} />
          </button>
          <ThemeToggle theme={props.theme} onToggle={props.onThemeToggle} />
        </div>
      </header>
      <MessageList
        messages={props.messages}
        awaitingFirstToken={props.awaitingFirstToken}
        chatPhase={props.chatPhase}
        onRetry={props.onRetry}
        sending={props.sending}
        onRate={props.onRate}
        onAsk={props.onAsk}
        onGoDeeper={props.onGoDeeper}
        onDockHiddenChange={setDockHidden}
        userImageUrls={props.userImageUrls}
      />
      <div className={effectiveDockHidden ? 'chat-dock chat-dock--hidden' : 'chat-dock'}>
        {props.showStorageNotice && (
          <div className="storage-note" role="note">
            <span>
              Chats live only in this browser's local storage and may be cleared. Save anything you
              want to keep.
            </span>
            <button
              type="button"
              className="storage-note-close"
              onClick={props.onDismissStorageNotice}
              aria-label="Dismiss"
            >
              <CloseIcon size={14} />
            </button>
          </div>
        )}
        <Composer
          value={props.composerValue}
          onChange={props.onComposerChange}
          onSubmit={props.onSubmit}
          onStop={props.onStop}
          disabled={false}
          asleep={props.asleep}
          sending={props.sending}
          listening={props.listening}
          speechSupported={props.speechSupported}
          onMicToggle={props.onMicToggle}
          image={props.image}
          imagePending={props.imagePending}
          onAttach={props.onAttach}
          onRemoveImage={props.onRemoveImage}
          onFocusChange={setComposerFocused}
          depth={props.depth}
          onDepthChange={props.onDepthChange}
        />
        {props.asleep && <SleepBanner retryAfter={props.retryAfter} lines={props.sleepLines} />}
        <AiNotice className="chat-footnote" />
        <CorpusStamp updated={props.corpusUpdated} />
      </div>
    </div>
  );
}
