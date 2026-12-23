/**
 * Entry point. The router lives here rather than inside `App` so that a single
 * `VoiceStudioModal` can be mounted once and serve all four pages — Landing and Chat (`App`),
 * Satoshi activity, and Terms & Privacy.
 */

import { StrictMode, useCallback, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { LegalPage } from './components/LegalPage';
import { SatoshiActivityPage } from './components/SatoshiActivityPage';
import { VoiceStudioModal } from './components/VoiceStudioModal';
import { usePathname } from './lib/router';
import './styles.css';

function Root() {
  const path = usePathname();
  const [voiceOpen, setVoiceOpen] = useState(false);
  /** The header button that opened the dialog, so focus returns to it when it closes. */
  const voiceTriggerRef = useRef<HTMLButtonElement | null>(null);

  const handleOpenVoice = useCallback((el: HTMLButtonElement) => {
    voiceTriggerRef.current = el;
    setVoiceOpen(true);
  }, []);

  const handleCloseVoice = useCallback(() => setVoiceOpen(false), []);

  return (
    <>
      {path === '/satoshi-activity' ? (
        <SatoshiActivityPage onOpenVoice={handleOpenVoice} />
      ) : path === '/terms' || path === '/privacy' ? (
        <LegalPage onOpenVoice={handleOpenVoice} />
      ) : (
        <App onOpenVoice={handleOpenVoice} />
      )}
      <VoiceStudioModal
        open={voiceOpen}
        onClose={handleCloseVoice}
        returnFocusRef={voiceTriggerRef}
      />
    </>
  );
}

const rootEl = document.getElementById('root');
if (!rootEl) throw new Error('Missing #root element');

createRoot(rootEl).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
