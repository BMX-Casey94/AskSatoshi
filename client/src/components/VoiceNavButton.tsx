/**
 * The top-right `Voice` pill, rendered by every page header.
 *
 * It draws nothing until the server reports read-aloud as enabled, so a deployment without a
 * Resemble key shows no control that could only disappoint. Status comes from the shared cache
 * in `lib/tts`: the first caller fetches `/api/tts/status`, and every later caller — including
 * the modal — reads the same promise, so four headers cost no extra requests.
 */

import { useEffect, useState } from 'react';
import { getTtsStatus, subscribeTtsStatus, type TtsStatus } from '../lib/tts';
import '../voiceStudio.css';
import { VoiceWaveIcon } from './icons';

interface Props {
  /** Receives the pressed button so the modal can hand focus back to it on close. */
  onOpen: (trigger: HTMLButtonElement) => void;
}

export function VoiceNavButton({ onOpen }: Props) {
  const [status, setStatus] = useState<TtsStatus | null>(null);

  useEffect(() => {
    let alive = true;
    void getTtsStatus().then((next) => {
      if (alive) setStatus(next);
    });
    const unsubscribe = subscribeTtsStatus((next) => {
      if (alive) setStatus(next);
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, []);

  if (!status?.enabled) return null;

  return (
    <button
      type="button"
      className="voice-nav-btn"
      onClick={(e) => onOpen(e.currentTarget)}
      aria-label="Open Satoshi Voice text-to-speech"
      title="Satoshi Voice — text-to-speech"
    >
      <VoiceWaveIcon size={15} className="voice-nav-btn-icon" />
      <span>Voice</span>
    </button>
  );
}
