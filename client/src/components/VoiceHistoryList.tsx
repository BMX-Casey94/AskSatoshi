/**
 * Saved paid clips, replayed from this browser. Nothing here costs anything: the audio was
 * already paid for, and the entry only points at the server's copy.
 */

import { useEffect } from 'react';
import type { VoiceClip } from '../lib/voiceHistory';
import { CloseIcon, PlayIcon, TrashIcon } from './icons';
import { ReadAloudPlayer } from './ReadAloudPlayer';

interface Props {
  clips: VoiceClip[];
  activeClipId: string | null;
  onSelectClip: (id: string | null) => void;
  onRemoveClip: (id: string) => void;
}

const CLIP_TIME = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

/**
 * `23 Dec, 14:30`. A timestamp that cannot be formatted falls back to nothing rather than
 * printing `Invalid Date` into the row.
 */
function formatClipTime(createdAt: number): string {
  if (!Number.isFinite(createdAt)) return '';
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) return '';
  const parts = CLIP_TIME.formatToParts(date);
  const pick = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? '';
  const day = pick('day');
  const month = pick('month');
  const hour = pick('hour');
  const minute = pick('minute');
  if (day === '' || month === '' || hour === '' || minute === '') return '';
  return `${day} ${month}, ${hour}:${minute}`;
}

export function VoiceHistoryList({ clips, activeClipId, onSelectClip, onRemoveClip }: Props) {
  // Removing the clip that is playing unmounts its player; clearing the selection keeps the
  // parent's state honest so a later clip with the same id still opens.
  useEffect(() => {
    if (activeClipId === null) return;
    if (clips.some((clip) => clip.id === activeClipId)) return;
    onSelectClip(null);
  }, [clips, activeClipId, onSelectClip]);

  return (
    <div className="voice-history">
      <p className="voice-history-note">
        Paid clips are saved in this browser's local storage so you can replay or download
        them anytime.
      </p>

      {clips.length === 0 ? (
        <p className="voice-state">
          No saved clips yet. Synthesise a reading and it will appear here.
        </p>
      ) : (
        <ul className="voice-history-list">
          {clips.map((clip) => {
            const open = activeClipId === clip.id;
            const time = formatClipTime(clip.createdAt);
            return (
              <li key={clip.id} className="voice-history-card" data-open={open ? 'true' : 'false'}>
                <div className="voice-history-head">
                  <span className="voice-quote-badge">{clip.sourceLabel}</span>
                  {time !== '' && <span className="voice-history-time">{time}</span>}
                </div>
                <p className="voice-history-snippet">{clip.snippet}</p>
                <div className="voice-history-foot">
                  <span className="voice-history-chars">
                    {clip.chars.toLocaleString('en-GB')} chars
                  </span>
                  <span className="voice-history-actions">
                    <button
                      type="button"
                      className="voice-history-play"
                      onClick={() => onSelectClip(open ? null : clip.id)}
                      aria-expanded={open}
                      aria-label={open ? 'Hide player' : 'Listen to saved clip'}
                    >
                      {open ? <CloseIcon size={13} /> : <PlayIcon size={13} />}
                      {open ? 'Hide player' : 'Listen'}
                    </button>
                    <button
                      type="button"
                      className="voice-history-remove"
                      onClick={() => onRemoveClip(clip.id)}
                      aria-label="Remove saved clip"
                      title="Remove from browser history"
                    >
                      <TrashIcon size={14} />
                    </button>
                  </span>
                </div>
                {open && (
                  <div className="voice-history-player">
                    <ReadAloudPlayer src={clip.audioUrl} />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
