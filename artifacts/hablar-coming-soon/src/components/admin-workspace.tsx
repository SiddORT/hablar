import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation } from 'wouter';
import { getAdminLogs, type AdminLog } from '@workspace/api-client-react';
import { ChevronDown, ChevronLeft, ChevronRight, ClipboardList, Database, Filter, History, Languages, ListTree, LogOut, Menu, RefreshCw, UserRound, X } from 'lucide-react';
import { LanguageMaster } from '@/components/language-master';
import { IssueMaster } from '@/components/issue-master';
import { BrandLogo } from '@/components/brand-logo';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import './admin-workspace.css';
import './panel-theme.css';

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

type Filters = { startDate?: string; endDate?: string };

function EventsDrawer({ log, onClose, returnFocus }: { log: AdminLog | null; onClose: () => void; returnFocus: () => void }) {
  return (
    <Sheet open={!!log} onOpenChange={(open) => { if (!open) onClose(); }}>
      <SheetContent side="right" className="aw-drawer" data-testid="drawer-audit-events" onCloseAutoFocus={(event) => { event.preventDefault(); returnFocus(); }}>
        {log && (
          <>
            <SheetHeader className="aw-drawer-head">
              <SheetTitle className="aw-drawer-title">Audit events</SheetTitle>
              <SheetDescription className="aw-muted">
                {log.events.length} event{log.events.length === 1 ? '' : 's'} for this session. Times in IST.
              </SheetDescription>
              <dl className="aw-fields aw-fields--tight aw-drawer-id">
                <div className="aw-field"><dt>User</dt><dd>{log.userName} <span className="aw-mono aw-sub">{log.userId}</span></dd></div>
                <div className="aw-field"><dt>Session ID</dt><dd className="aw-mono">{log.sessionId}</dd></div>
                <div className="aw-field"><dt>Started</dt><dd>{when(log.startTime)}</dd></div>
              </dl>
            </SheetHeader>
            <div className="aw-drawer-body">
              {log.events.length === 0 ? (
                <p className="aw-muted">No audit events recorded for this session.</p>
              ) : (
                <ol className="aw-events-list">
                  {log.events.map((ev) => (
                    <li key={ev.id} className="aw-event" data-testid={`row-event-${ev.id}`}>
                      <div className="aw-event-top">
                        <strong>{ev.event}</strong>
                        <time dateTime={ev.timestamp}>{when(ev.timestamp)}</time>
                      </div>
                      <dl className="aw-fields aw-fields--tight">
                        <div className="aw-field"><dt>Event ID</dt><dd className="aw-mono">{ev.id}</dd></div>
                        <div className="aw-field"><dt>IP address</dt><dd className="aw-mono">{ev.ip ?? '—'}</dd></div>
                        <div className="aw-field"><dt>Browser / user agent</dt><dd className="aw-mono">{ev.userAgent || '—'}</dd></div>
                      </dl>
                    </li>
                  ))}
                </ol>
              )}
            </div>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

function ActivityLogs({ onAuthLost }: Pick<Props, 'onAuthLost'>) {
  const [pageSize, setPageSize] = useState(20);
  const [stack, setStack] = useState<(string | undefined)[]>([undefined]);
  const cursor = stack[stack.length - 1];
  const [filters, setFilters] = useState<Filters>({});
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [draftStart, setDraftStart] = useState('');
  const [draftEnd, setDraftEnd] = useState('');
  const [filterError, setFilterError] = useState<string | null>(null);
  const [selected, setSelected] = useState<AdminLog | null>(null);
  const eventsTrigger = useRef<HTMLButtonElement | null>(null);
  const [state, setState] = useState<{ kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'ok'; items: AdminLog[]; next: string | null }>({ kind: 'loading' });
  const [tick, setTick] = useState(0);
  const authRef = useRef(onAuthLost);
  authRef.current = onAuthLost;
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    setSelected(null);
    setState({ kind: 'loading' });
    const params: { before?: string; limit: number; startDate?: string; endDate?: string } = { limit: pageSize };
    if (cursor) params.before = cursor;
    if (filters.startDate) params.startDate = filters.startDate;
    if (filters.endDate) params.endDate = filters.endDate;
    getAdminLogs(params, { credentials: 'same-origin', signal: ctrl.signal })
      .then((res) => { if (!ctrl.signal.aborted) setState({ kind: 'ok', items: res.items, next: res.nextCursor }); })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        const s = statusOf(err);
        if (s === 401 || s === 403) {
          setState({ kind: 'loading' });
          authRef.current('You were signed out. Please sign in again.');
          return;
        }
        setState({ kind: 'error', message: s === 400 ? 'Those dates could not be used. Please check the range.' : err instanceof TypeError ? 'The connection was interrupted.' : 'We could not load activity logs.' });
      });
    return () => ctrl.abort();
  }, [cursor, filters, tick, pageSize]);

  const refresh = useCallback(() => { setSelected(null); setTick((t) => t + 1); }, []);
  const page = stack.length;
  const loading = state.kind === 'loading';

  function apply(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (draftStart && draftEnd && draftStart > draftEnd) {
      setFilterError('Start date must be on or before end date.');
      return;
    }
    setFilterError(null);
    setSelected(null);
    setStack([undefined]);
    setFilters({ startDate: draftStart || undefined, endDate: draftEnd || undefined });
    setTick((t) => t + 1);
  }

  function reset() {
    setDraftStart(''); setDraftEnd(''); setFilterError(null); setSelected(null);
    setStack([undefined]); setFilters({}); setTick((t) => t + 1);
  }

  function go(next: (s: (string | undefined)[]) => (string | undefined)[]) {
    setSelected(null);
    setStack(next);
    headingRef.current?.focus();
  }

  const filtered = !!(filters.startDate || filters.endDate);

  return (
    <section className="aw-logs" aria-labelledby="aw-logs-heading">
      <div className="aw-logs-head">
        <div>
          <span className="section-kicker">Authentication history</span>
          <h1 id="aw-logs-heading" ref={headingRef} tabIndex={-1}>Activity Logs</h1>
          <p className="aw-muted">Superadmin sessions and audit history. Times shown in India Standard Time. Pages use stable session ID order.</p>
        </div>
        <div className="aw-logs-actions">
          <button type="button" className="aw-btn aw-filter-toggle" onClick={() => setFiltersOpen((open) => !open)}
            aria-expanded={filtersOpen} aria-controls="aw-date-filters"
            aria-label={`${filtersOpen ? 'Hide' : 'Show'} filters${filtered ? ' (date range applied)' : ''}`}
            data-testid="button-toggle-filters">
            <Filter size={16} aria-hidden="true" />
            {filtered && <span className="aw-filter-dot" aria-hidden="true" />}
          </button>
          <button type="button" className="aw-btn" onClick={refresh} disabled={loading} data-testid="button-refresh-logs">
            <RefreshCw size={16} aria-hidden="true" className={loading ? 'aw-spin' : undefined} /> Refresh
          </button>
        </div>
      </div>

      <form id="aw-date-filters" className="aw-filters" hidden={!filtersOpen} onSubmit={apply} noValidate aria-label="Filter by session start date (IST)">
        <div className="aw-filter-field">
          <label htmlFor="aw-start">From (session start, IST)</label>
          <input id="aw-start" type="date" value={draftStart} max={draftEnd || undefined} onChange={(e) => setDraftStart(e.target.value)}
            aria-invalid={!!filterError} aria-describedby={filterError ? 'aw-filter-error' : undefined} data-testid="input-start-date" />
        </div>
        <div className="aw-filter-field">
          <label htmlFor="aw-end">To (inclusive)</label>
          <input id="aw-end" type="date" value={draftEnd} min={draftStart || undefined} onChange={(e) => setDraftEnd(e.target.value)}
            aria-invalid={!!filterError} aria-describedby={filterError ? 'aw-filter-error' : undefined} data-testid="input-end-date" />
        </div>
        <div className="aw-filter-actions">
          <button type="submit" className="aw-btn aw-btn--primary" disabled={loading} data-testid="button-apply-filters">Apply</button>
          <button type="button" className="aw-btn" onClick={reset} disabled={loading || (!filtered && !draftStart && !draftEnd)} data-testid="button-reset-filters">Reset</button>
        </div>
        {filterError && <p id="aw-filter-error" className="form-status form-status--error aw-filter-error" role="alert">{filterError}</p>}
      </form>

      <div aria-live="polite" aria-busy={loading}>
        {loading && <span className="visually-hidden" role="status">Loading activity logs</span>}
        {state.kind === 'error' && (
          <div className="aw-state" role="alert">
            <p>{state.message}</p>
            <button type="button" className="aw-btn" onClick={refresh} data-testid="button-retry-logs">Try again</button>
          </div>
        )}
        {state.kind === 'ok' && state.items.length === 0 && (
          <div className="aw-state" data-testid="text-logs-empty">
            <History size={28} aria-hidden="true" />
            <p>{filtered ? 'No sessions started in that date range.' : page > 1 ? 'No more sessions.' : 'No sessions have been recorded yet.'}</p>
          </div>
        )}
        {(loading || (state.kind === 'ok' && state.items.length > 0)) && (
          <div className="aw-table-wrap" role="region" aria-label="Session history table" tabIndex={0}>
            <table className="aw-table">
              <thead>
                <tr>
                  <th scope="col">Sr. No.</th>
                  <th scope="col">User</th>
                  <th scope="col">Session ID</th>
                  <th scope="col">Status</th>
                  <th scope="col">Started</th>
                  <th scope="col">Last activity</th>
                  <th scope="col">Idle deadline</th>
                  <th scope="col">Absolute deadline</th>
                  <th scope="col">Stopped</th>
                  <th scope="col">Stop reason</th>
                  <th scope="col">Processed</th>
                  <th scope="col"><span className="visually-hidden">Audit events</span></th>
                </tr>
              </thead>
              <tbody>
                {loading
                  ? [0, 1, 2, 3].map((i) => (
                    <tr key={i} className="aw-skel-row" aria-hidden="true">{Array.from({ length: 12 }, (_, j) => <td key={j}><i /></td>)}</tr>
                  ))
                  : state.kind === 'ok' && state.items.map((log, index) => (
                    <tr key={log.sessionId} data-testid={`row-session-${log.sessionId}`}>
                      <td>{(page - 1) * pageSize + index + 1}</td>
                      <td><span className="aw-user">{log.userName}</span><span className="aw-mono aw-sub">{log.userId}</span></td>
                      <td className="aw-mono aw-id">{log.sessionId}</td>
                      <td><span className={`aw-pill ${log.stopTime ? '' : 'aw-pill--live'}`}>{log.stopTime ? 'Ended' : 'Open'}</span></td>
                      <td>{when(log.startTime)}</td>
                      <td>{when(log.lastActivity)}</td>
                      <td>{when(log.idleDeadline)}</td>
                      <td>{when(log.absoluteDeadline)}</td>
                      <td>{when(log.stopTime)}</td>
                      <td className="aw-reason-cell">{log.stopReason ?? '—'}</td>
                      <td>{when(log.processedAt)}</td>
                      <td>
                        <button type="button" className="aw-btn aw-btn--sm" onClick={(event) => { eventsTrigger.current = event.currentTarget; setSelected(log); }}
                          aria-label={`View ${log.events.length} audit events for session ${log.sessionId}`} data-testid={`button-events-${log.sessionId}`}>
                          <ListTree size={15} aria-hidden="true" /> Events ({log.events.length})
                        </button>
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <nav className="aw-pager" aria-label="Activity log pages">
        <label className="aw-page-size">
          Rows per page
          <select value={pageSize} disabled={loading} data-testid="select-logs-page-size"
            onChange={(event) => { setSelected(null); setStack([undefined]); setPageSize(Number(event.target.value)); }}>
            {[10, 20, 50, 100].map((size) => <option key={size} value={size}>{size}</option>)}
          </select>
        </label>
        <div className="aw-page-controls">
        <button type="button" className="aw-btn" disabled={page <= 1 || loading}
          onClick={() => go((s) => s.slice(0, -1))} data-testid="button-prev-logs">
          <ChevronLeft size={16} aria-hidden="true" /> Previous
        </button>
        <span className="aw-muted aw-page-summary" data-testid="text-logs-page" aria-live="polite">
          Page {page}
          {state.kind === 'ok' && <small>{state.items.length ? `Rows ${(page - 1) * pageSize + 1}–${(page - 1) * pageSize + state.items.length}` : '0 rows'}</small>}
        </span>
        <button type="button" className="aw-btn" disabled={state.kind !== 'ok' || !state.next}
          onClick={() => { if (state.kind === 'ok' && state.next) { const n = state.next; go((s) => [...s, n]); } }} data-testid="button-next-logs">
          Next <ChevronRight size={16} aria-hidden="true" />
        </button>
        </div>
      </nav>

      <EventsDrawer log={selected} onClose={() => setSelected(null)} returnFocus={() => { if (eventsTrigger.current?.isConnected) eventsTrigger.current.focus(); }} />
    </section>
  );
}

function Sidebar({ open, onClose, path, collapsed, onCollapse }: { open: boolean; onClose: () => void; path: string; collapsed: boolean; onCollapse: () => void }) {
  const inMasters = path.startsWith('/admin/masters');
  const [mastersOpen, setMastersOpen] = useState(inMasters);
  useEffect(() => { if (inMasters) setMastersOpen(true); }, [inMasters]);
  return (
    <>
      <div className={`aw-side-scrim${open ? ' is-open' : ''}`} onClick={onClose} aria-hidden="true" />
      <nav id="aw-sidebar" className={`aw-side${open ? ' is-open' : ''}`} aria-label="Admin navigation"
        onKeyDown={(e) => { if (e.key === 'Escape' && open) { onClose(); document.getElementById('aw-side-toggle')?.focus(); } }}>
        <button type="button" className="aw-side-collapse" onClick={onCollapse} aria-expanded={!collapsed}
          aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} data-testid="button-collapse-sidebar">
          {collapsed ? <ChevronRight size={17} aria-hidden="true" /> : <ChevronLeft size={17} aria-hidden="true" />}
        </button>
        <ul className="aw-side-list">
          <li>
            <button type="button" className={`aw-side-item${inMasters ? ' is-within' : ''}`} aria-expanded={mastersOpen} aria-controls="aw-masters-sub"
              onClick={() => setMastersOpen((v) => !v)} title="Masters" data-testid="button-nav-masters">
              <Database size={17} aria-hidden="true" /> <span className="aw-side-text">Masters</span>
              <ChevronDown size={15} aria-hidden="true" className="aw-side-chev" />
            </button>
            <ul id="aw-masters-sub" className="aw-side-sub" hidden={!mastersOpen}>
              <li>
                <Link href="/admin/masters/languages" onClick={onClose}
                  className={`aw-side-link${path === '/admin/masters/languages' ? ' is-active' : ''}`}
                  aria-current={path === '/admin/masters/languages' ? 'page' : undefined} title="Language Master" data-testid="link-nav-languages">
                  <Languages size={15} aria-hidden="true" /> <span className="aw-side-text">Language Master</span>
                </Link>
              </li>
              <li>
                <Link href="/admin/masters/issues" onClick={onClose}
                  className={`aw-side-link${path === '/admin/masters/issues' ? ' is-active' : ''}`}
                  aria-current={path === '/admin/masters/issues' ? 'page' : undefined} title="Issue Master" data-testid="link-nav-issues">
                  <ClipboardList size={15} aria-hidden="true" /> <span className="aw-side-text">Issue Master</span>
                </Link>
              </li>
            </ul>
          </li>
          <li>
            <Link href="/admin/activity-logs" onClick={onClose}
              className={`aw-side-item${path === '/admin/activity-logs' ? ' is-active' : ''}`}
              aria-current={path === '/admin/activity-logs' ? 'page' : undefined} title="Activity Logs" data-testid="link-nav-activity-logs">
              <History size={17} aria-hidden="true" /> <span className="aw-side-text">Activity Logs</span>
            </Link>
          </li>
        </ul>
      </nav>
    </>
  );
}

export function AdminWorkspace({ onLogout, loggingOut, error, onAuthLost }: Props) {
  const [location] = useLocation();
  const path = location.replace(/\/$/, '');
  const isLogs = path === '/admin/activity-logs';
  const isLanguages = path === '/admin/masters/languages';
  const isIssues = path === '/admin/masters/issues';
  const [sideOpen, setSideOpen] = useState(false);
  useEffect(() => { setSideOpen(false); }, [path]);
  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem('hablar-admin-sidebar') === 'collapsed'; } catch { return false; }
  });
  useEffect(() => {
    try { localStorage.setItem('hablar-admin-sidebar', collapsed ? 'collapsed' : 'open'); } catch { /* storage unavailable */ }
  }, [collapsed]);
  return (
    <div className="aw-shell" onKeyDown={(event) => {
      if (event.key === 'Escape' && sideOpen) {
        event.preventDefault();
        setSideOpen(false);
        document.getElementById('aw-side-toggle')?.focus();
      }
    }}>
      <header className="aw-nav">
        <div className="aw-nav-left">
          <button id="aw-side-toggle" type="button" className="aw-side-toggle" aria-controls="aw-sidebar" aria-expanded={sideOpen}
            aria-label={sideOpen ? 'Close navigation' : 'Open navigation'} onClick={() => setSideOpen((v) => !v)} data-testid="button-toggle-sidebar">
            {sideOpen ? <X size={20} aria-hidden="true" /> : <Menu size={20} aria-hidden="true" />}
          </button>
          <Link href="/admin" className="aw-logo" aria-label="HABLAR admin home" data-testid="link-admin-home">
            <BrandLogo src={`${import.meta.env.BASE_URL}brand/hablar-logo-transparent.png`} alt="HABLAR" />
          </Link>
        </div>
        <ProfileMenu onLogout={onLogout} loggingOut={loggingOut} />
      </header>
      <div className={`aw-body${collapsed ? ' aw-body--collapsed' : ''}`}>
        <Sidebar open={sideOpen} onClose={() => setSideOpen(false)} path={path}
          collapsed={collapsed} onCollapse={() => setCollapsed((v) => !v)} />
        <main className={`aw-main${isLogs || isLanguages || isIssues ? ' aw-main--wide' : ''}`} id="admin-main" tabIndex={-1}>
          {error && <p className="form-status form-status--error aw-error" role="alert">{error}</p>}
          {isLogs ? <ActivityLogs onAuthLost={onAuthLost} />
            : isLanguages ? <LanguageMaster onAuthLost={onAuthLost} />
            : isIssues ? <IssueMaster onAuthLost={onAuthLost} />
            : <h1 className="visually-hidden" id="admin-heading">HABLAR admin</h1>}
        </main>
      </div>
    </div>
  );
}
