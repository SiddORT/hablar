import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'wouter';
import { getAdminLogs, type AdminLog } from '@workspace/api-client-react';
import { ChevronDown, ChevronLeft, ChevronRight, History, LogOut, RefreshCw, UserRound } from 'lucide-react';
import { BrandLogo } from '@/components/brand-logo';
import './admin-workspace.css';

const PAGE_SIZE = 20;
const fmt = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true,
});

function when(value: string | null | undefined) {
  if (!value) return '—';
  const t = Date.parse(value);
  return Number.isNaN(t) ? value : `${fmt.format(t)} IST`;
}

function statusOf(error: unknown): number | undefined {
  const s = (error as { status?: unknown } | null)?.status;
  return typeof s === 'number' ? s : undefined;
}

type Props = {
  onLogout: () => void;
  loggingOut: boolean;
  error: string | null;
  onAuthLost: (message: string) => void;
};

function ProfileMenu({ onLogout, loggingOut }: Pick<Props, 'onLogout' | 'loggingOut'>) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const items = useRef<(HTMLElement | null)[]>([]);
  const [, navigate] = useLocation();

  useEffect(() => {
    if (!open) return;
    items.current[0]?.focus();
    const onDown = (e: PointerEvent) => { if (!wrap.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [open]);

  function onKey(e: React.KeyboardEvent) {
    const list = items.current.filter(Boolean) as HTMLElement[];
    const i = list.indexOf(document.activeElement as HTMLElement);
    if (e.key === 'Escape') { setOpen(false); trigger.current?.focus(); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); list[(i + 1) % list.length]?.focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); list[(i - 1 + list.length) % list.length]?.focus(); }
    else if (e.key === 'Home') { e.preventDefault(); list[0]?.focus(); }
    else if (e.key === 'End') { e.preventDefault(); list[list.length - 1]?.focus(); }
    else if (e.key === 'Tab') setOpen(false);
  }

  return (
    <div className="aw-profile" ref={wrap}>
      <button
        ref={trigger}
        type="button"
        className="aw-profile-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls="aw-profile-menu"
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => { if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); } }}
        data-testid="button-admin-profile"
      >
        <span className="aw-avatar" aria-hidden="true"><UserRound size={18} /></span>
        <span className="aw-role">Superadmin</span>
        <ChevronDown size={16} aria-hidden="true" className="aw-chev" />
      </button>
      {open && (
        <div id="aw-profile-menu" role="menu" aria-label="Account" className="aw-menu" onKeyDown={onKey}>
          <button
            ref={(el) => { items.current[0] = el; }}
            role="menuitem" type="button" className="aw-menu-item"
            onClick={() => { setOpen(false); navigate('/admin/activity-logs'); }}
            data-testid="menu-activity-logs"
          >
            <History size={17} aria-hidden="true" /> Activity Logs
          </button>
          <button
            ref={(el) => { items.current[1] = el; }}
            role="menuitem" type="button" className="aw-menu-item aw-menu-item--danger"
            disabled={loggingOut}
            onClick={() => { setOpen(false); onLogout(); }}
            data-testid="button-admin-logout"
          >
            <LogOut size={17} aria-hidden="true" /> {loggingOut ? 'Signing out…' : 'Sign out'}
          </button>
        </div>
      )}
    </div>
  );
}

function Field({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="aw-field">
      <dt>{label}</dt>
      <dd className={mono ? 'aw-mono' : undefined}>{value}</dd>
    </div>
  );
}

function SessionCard({ log }: { log: AdminLog }) {
  const active = !log.stopTime;
  return (
    <li className="aw-session" data-testid={`card-session-${log.sessionId}`}>
      <header className="aw-session-head">
        <span className={`aw-pill ${active ? 'aw-pill--live' : ''}`}>{active ? 'Open' : 'Ended'}</span>
        <h3>{when(log.startTime)}</h3>
        {log.stopReason && <span className="aw-reason">{log.stopReason}</span>}
      </header>
      <dl className="aw-fields">
        <Field label="Session ID" value={log.sessionId} mono />
        <Field label="User ID" value={log.userId} mono />
        <Field label="Started" value={when(log.startTime)} />
        <Field label="Last activity" value={when(log.lastActivity)} />
        <Field label="Idle deadline" value={when(log.idleDeadline)} />
        <Field label="Absolute deadline" value={when(log.absoluteDeadline)} />
        <Field label="Stopped" value={when(log.stopTime)} />
        <Field label="Stop reason" value={log.stopReason ?? '—'} />
        <Field label="Processed" value={when(log.processedAt)} />
      </dl>
      <details className="aw-events">
        <summary>Audit events ({log.events.length})</summary>
        {log.events.length === 0 ? (
          <p className="aw-muted">No audit events recorded for this session.</p>
        ) : (
          <ol>
            {log.events.map((ev) => (
              <li key={ev.id} className="aw-event" data-testid={`row-event-${ev.id}`}>
                <div className="aw-event-top">
                  <strong>{ev.event}</strong>
                  <time dateTime={ev.timestamp}>{when(ev.timestamp)}</time>
                </div>
                <dl className="aw-fields aw-fields--tight">
                  <Field label="Event ID" value={ev.id} mono />
                  <Field label="IP address" value={ev.ip ?? '—'} mono />
                  <Field label="User agent" value={ev.userAgent || '—'} mono />
                </dl>
              </li>
            ))}
          </ol>
        )}
      </details>
    </li>
  );
}

function ActivityLogs({ onAuthLost }: Pick<Props, 'onAuthLost'>) {
  const [stack, setStack] = useState<(string | undefined)[]>([undefined]);
  const cursor = stack[stack.length - 1];
  const [state, setState] = useState<{ kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'ok'; items: AdminLog[]; next: string | null }>({ kind: 'loading' });
  const [tick, setTick] = useState(0);
  const authRef = useRef(onAuthLost);
  authRef.current = onAuthLost;
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    setState({ kind: 'loading' });
    getAdminLogs({ before: cursor, limit: PAGE_SIZE }, { credentials: 'same-origin', signal: ctrl.signal })
      .then((res) => { if (!ctrl.signal.aborted) setState({ kind: 'ok', items: res.items, next: res.nextCursor }); })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        const s = statusOf(err);
        if (s === 401 || s === 403) {
          setState({ kind: 'loading' });
          authRef.current('You were signed out. Please sign in again.');
          return;
        }
        setState({ kind: 'error', message: err instanceof TypeError ? 'The connection was interrupted.' : 'We could not load activity logs.' });
      });
    return () => ctrl.abort();
  }, [cursor, tick]);

  const refresh = useCallback(() => setTick((t) => t + 1), []);
  const page = stack.length;

  return (
    <section className="aw-logs" aria-labelledby="aw-logs-heading">
      <div className="aw-logs-head">
        <div>
          <span className="section-kicker">Authentication history</span>
          <h1 id="aw-logs-heading" ref={headingRef} tabIndex={-1}>Activity Logs</h1>
          <p className="aw-muted">Superadmin sessions and their audit events. Times shown in India Standard Time. Pages use stable session ID order.</p>
        </div>
        <button type="button" className="aw-btn" onClick={refresh} disabled={state.kind === 'loading'} data-testid="button-refresh-logs">
          <RefreshCw size={16} aria-hidden="true" className={state.kind === 'loading' ? 'aw-spin' : undefined} /> Refresh
        </button>
      </div>

      <div aria-live="polite" aria-busy={state.kind === 'loading'}>
        {state.kind === 'loading' && (
          <ul className="aw-list" aria-hidden="true">
            {[0, 1, 2].map((i) => <li key={i} className="aw-session aw-skel"><i /><i /><i /></li>)}
          </ul>
        )}
        {state.kind === 'loading' && <span className="visually-hidden" role="status">Loading activity logs</span>}
        {state.kind === 'error' && (
          <div className="aw-state" role="alert">
            <p>{state.message}</p>
            <button type="button" className="aw-btn" onClick={refresh} data-testid="button-retry-logs">Try again</button>
          </div>
        )}
        {state.kind === 'ok' && state.items.length === 0 && (
          <div className="aw-state" data-testid="text-logs-empty">
            <History size={28} aria-hidden="true" />
            <p>{page > 1 ? 'No older sessions on this page.' : 'No sessions have been recorded yet.'}</p>
          </div>
        )}
        {state.kind === 'ok' && state.items.length > 0 && (
          <ul className="aw-list">{state.items.map((log) => <SessionCard key={log.sessionId} log={log} />)}</ul>
        )}
      </div>

      <nav className="aw-pager" aria-label="Activity log pages">
        <button type="button" className="aw-btn" disabled={page <= 1 || state.kind === 'loading'}
          onClick={() => { setStack((s) => s.slice(0, -1)); headingRef.current?.focus(); }} data-testid="button-prev-logs">
          <ChevronLeft size={16} aria-hidden="true" /> Previous
        </button>
        <span className="aw-muted" data-testid="text-logs-page">Page {page}</span>
        <button type="button" className="aw-btn" disabled={state.kind !== 'ok' || !state.next}
          onClick={() => { if (state.kind === 'ok' && state.next) { const n = state.next; setStack((s) => [...s, n]); headingRef.current?.focus(); } }} data-testid="button-next-logs">
          Next <ChevronRight size={16} aria-hidden="true" />
        </button>
      </nav>
    </section>
  );
}

export function AdminWorkspace({ onLogout, loggingOut, error, onAuthLost }: Props) {
  const [location] = useLocation();
  const isLogs = location.replace(/\/$/, '') === '/admin/activity-logs';
  return (
    <div className="aw-shell">
      <header className="aw-nav">
        <Link href="/admin" className="aw-logo" aria-label="HABLAR admin home" data-testid="link-admin-home">
          <BrandLogo src={`${import.meta.env.BASE_URL}brand/hablar-logo-transparent.png`} alt="HABLAR" />
        </Link>
        <ProfileMenu onLogout={onLogout} loggingOut={loggingOut} />
      </header>
      <main className="aw-main" id="admin-main" tabIndex={-1}>
        {error && <p className="form-status form-status--error aw-error" role="alert">{error}</p>}
        {isLogs ? <ActivityLogs onAuthLost={onAuthLost} /> : <h1 className="visually-hidden" id="admin-heading">HABLAR admin</h1>}
      </main>
    </div>
  );
}
