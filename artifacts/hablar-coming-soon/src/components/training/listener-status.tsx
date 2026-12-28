import { useEffect, useRef, useState } from 'react';
import { getMyListenerStatus, type MyListenerStatus } from '@workspace/api-client-react';
import { BadgeCheck, ExternalLink } from 'lucide-react';
import './training.css';

/** On the agent's home page: that they are qualified, and any video call waiting for them. */
export function ListenerStatus({ onSignedOut }: { onSignedOut: () => void }) {
  const [status, setStatus] = useState<MyListenerStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const signedOut = useRef(onSignedOut);
  signedOut.current = onSignedOut;

  useEffect(() => {
    let current = true;
    const load = () => {
      getMyListenerStatus({ credentials: 'same-origin' })
        .then((next) => { if (current) { setStatus(next); setFailed(false); } })
        .catch((error) => {
          if (!current) return;
          if ((error as { status?: number }).status === 401) signedOut.current();
          else setFailed(true);
        });
    };
    load();
    window.addEventListener('focus', load);
    return () => { current = false; window.removeEventListener('focus', load); };
  }, []);

  if (failed) return <p className="tr-muted" role="alert">We could not check your qualification and video call. Please reload the page.</p>;
  if (!status || (!status.qualified && !status.videoCallUrl)) return null;
  return (
    <div className="tr-actions tr-home">
      {status.qualified && (
        <p className="tr-status tr-status--passed tr-qualified" role="status" data-testid="status-agent-qualified">
          <BadgeCheck size={16} aria-hidden="true" /> You are qualified as a listener
        </p>
      )}
      {status.videoCallUrl && (
        <a className="tr-button tr-button--primary" href={status.videoCallUrl} target="_blank" rel="noopener noreferrer" data-testid="link-agent-video-call">
          <ExternalLink size={16} aria-hidden="true" /> Open your video call
        </a>
      )}
    </div>
  );
}
