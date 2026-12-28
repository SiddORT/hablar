import { useEffect, useState } from 'react';
import { getAgentSessions, revokeAgentSession, type AgentPortalSession } from '@workspace/api-client-react';
import { Monitor, X } from 'lucide-react';
import { Rainbow } from '@/components/rainbow-text';
import '@/components/agent-form.css';

const WRITE = { headers: { 'X-Hablar-Intent': 'agent' }, credentials: 'same-origin' as const };
const READ = { credentials: 'same-origin' as const };

const statusOf = (error: unknown) => (error as { status?: number } | null)?.status;

function formatSessionTime(value: string) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
}

function describeSessionDevice(userAgent: string) {
  const browser = /Edg(?:e|A|iOS)?\//.test(userAgent) ? 'Microsoft Edge'
    : /OPR\//.test(userAgent) ? 'Opera'
      : /(?:Chrome|CriOS)\//.test(userAgent) ? 'Google Chrome'
        : /(?:Firefox|FxiOS)\//.test(userAgent) ? 'Firefox'
          : /Safari\//.test(userAgent) ? 'Safari'
            : 'Browser';
  const platform = /iPhone|iPad|iPod/.test(userAgent) ? 'iPhone or iPad'
    : /Android/.test(userAgent) ? 'Android device'
      : /Windows/.test(userAgent) ? 'Windows'
        : /Mac OS X|Macintosh/.test(userAgent) ? 'Mac'
          : /Linux/.test(userAgent) ? 'Linux'
            : 'device';
  return `${browser} on ${platform}`;
}

export function AgentSessions({ onSignedOut }: { onSignedOut: () => void }) {
  const [portalSessions, setPortalSessions] = useState<AgentPortalSession[] | null>(null);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [revokingSessionId, setRevokingSessionId] = useState<string | null>(null);

  // Loaded again on return and each minute. The portal itself watches for this session ending.
  useEffect(() => {
    let current = true;
    const check = () => {
      if (document.visibilityState !== 'visible') return;
      getAgentSessions(READ)
        .then((result) => {
          if (current) {
            setPortalSessions(result.items);
            setSessionsError(null);
          }
        })
        .catch((err) => {
          if (!current) return;
          if (statusOf(err) !== 401) setSessionsError('We could not load your active sessions. Please try again.');
        });
    };
    check();
    const poll = setInterval(check, 60_000);
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      current = false;
      clearInterval(poll);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, []);

  async function endSession(target: AgentPortalSession) {
    if (target.current || revokingSessionId) return;
    setRevokingSessionId(target.sessionId);
    setSessionsError(null);
    try {
      await revokeAgentSession(target.sessionId, WRITE);
      setPortalSessions((current) => current?.filter((item) => item.sessionId !== target.sessionId) ?? null);
    } catch (err) {
      if (statusOf(err) === 401) {
        onSignedOut();
      } else if (statusOf(err) === 404) {
        setPortalSessions((current) => current?.filter((item) => item.sessionId !== target.sessionId) ?? null);
      } else {
        setSessionsError('We could not end that session. Please try again.');
      }
    } finally {
      setRevokingSessionId(null);
    }
  }

  return (
    <section className="agent-sessions" aria-labelledby="agent-heading" aria-busy={portalSessions === null}>
      <h1 id="agent-heading"><Rainbow>Active sessions</Rainbow></h1>
      <p className="agent-sessions__intro">Review where your agent portal is signed in. Ending a session will not sign you out here.</p>
      {portalSessions === null && !sessionsError && <p className="agent-sessions__status" role="status">Loading active sessions…</p>}
      {sessionsError && <p className="agent-sessions__status agent-sessions__status--error" role="alert" data-testid="text-agent-sessions-error">{sessionsError}</p>}
      {portalSessions?.length === 0 && <p className="agent-sessions__status" role="status">No active sessions were found.</p>}
      {!!portalSessions?.length && (
        <ul className="agent-sessions__list" data-testid="list-agent-sessions">
          {portalSessions.map((item) => (
            <li className="agent-sessions__item" key={item.sessionId} data-testid={`item-agent-session-${item.sessionId}`}>
              <div className="agent-sessions__icon" aria-hidden="true"><Monitor size={18} /></div>
              <div className="agent-sessions__details">
                <div className="agent-sessions__title">
                  <strong>{item.userAgent ? describeSessionDevice(item.userAgent) : 'Browser details unavailable'}</strong>
                  {item.current && <span className="agent-sessions__current">This session</span>}
                </div>
                <p>Signed in {formatSessionTime(item.startedAt)}</p>
                <p>Last active {formatSessionTime(item.lastActivityAt)}</p>
                {item.ip && <p>IP address {item.ip}</p>}
              </div>
              {!item.current && (
                <button className="agent-sessions__revoke" type="button"
                  aria-label={`End session from ${item.userAgent ? describeSessionDevice(item.userAgent) : 'this browser'}`}
                  data-testid={`button-agent-end-session-${item.sessionId}`}
                  disabled={revokingSessionId !== null}
                  onClick={() => { void endSession(item); }}>
                  {revokingSessionId === item.sessionId
                    ? <>Ending…</>
                    : <><X size={16} aria-hidden="true" /> End session</>}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
