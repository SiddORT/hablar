import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation } from 'wouter';
import { getAdminLogs, getSystemSettings, type AdminLog } from '@workspace/api-client-react';
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, ClipboardList, Contact, Database, Download, Ear, Filter, GraduationCap, Headphones, History, IndianRupee, Languages, ListTree, LogOut, Menu, RefreshCw, Search, Settings, UserRound, X } from 'lucide-react';
import { LanguageMaster } from '@/components/language-master';
import { IssueMaster } from '@/components/issue-master';
import { PlanMaster } from '@/components/plan-master';
import { AgentMaster } from '@/components/agent-master';
import { TrainingMaster } from '@/components/training/training-master';
import { ListenerList } from '@/components/listener-list';
import { WaitlistContacts } from '@/components/waitlist-contacts';
import { DownloadLogs } from '@/components/download-logs';
import { BrandLogo } from '@/components/brand-logo';
import { TablePager } from '@/components/table-pager';
import { SettingsPage } from '@/components/settings-page';
import { DEFAULT_DISPLAY, formatDate, formatDateTime, type DisplaySettings } from '@/lib/display-settings';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import './admin-workspace.css';
import './panel-theme.css';
import { Rainbow } from '@/components/rainbow-text';

const REASONS: Record<string, string> = {
  logout: 'Signed out', idle_timeout: 'Timed out', absolute_expiry: 'Session limit reached', revocation: 'Ended by system',
};
const EVENTS: Record<string, string> = {
  login: 'Signed in', logout: 'Signed out', contacts_viewed: 'Viewed waitlist contacts',
  contacts_exported_csv: 'Exported waitlist contacts (CSV)', contacts_exported_xlsx: 'Exported waitlist contacts (Excel)',
  email_settings_updated: 'Updated email settings', sms_settings_updated: 'Updated SMS settings',
  email_configuration_created: 'Added email configuration', sms_configuration_created: 'Added SMS configuration',
  email_default_changed: 'Changed default email configuration', sms_default_changed: 'Changed default SMS configuration',
};

const TEMPLATE_ACTIONS: Record<string, string> = {
  updated: 'Updated template', restored: 'Restored default template', activated: 'Turned on template',
  deactivated: 'Turned off template', test_requested: 'Requested a test of template',
};
const TEMPLATE_NAMES: Record<string, string> = {
  waitlist_confirmation: 'Waitlist confirmation', admin_signup_notice: 'Admin new-signup notice',
  agent_registration: 'New agent registration notice', agent_invitation: 'Agent invitation',
  agent_sign_in_code: 'Agent sign-in code', listener_verification: 'Caller verification code',
  agent_verification: 'Agent verification code', caller_sign_in_code: 'Caller sign-in code',
  training_assignment: 'Training assigned',
};

function exportDateRange(event: AdminLog['events'][number]) {
  if (!event.event.startsWith('contacts_exported_')) return null;
  if (event.signupStartDate === undefined || event.signupEndDate === undefined) {
    return 'Signup dates not recorded';
  }
  if (!event.signupStartDate && !event.signupEndDate) return 'All contacts';
  if (!event.signupEndDate) return `From ${event.signupStartDate} onward`;
  if (!event.signupStartDate) return `Through ${event.signupEndDate}`;
  return `${event.signupStartDate} to ${event.signupEndDate} (inclusive)`;
}

/** Template events read "template_<action>.<event>.<channel>". */
function eventLabel(value: string) {
  const [action, name, channel] = value.split('.');
  const verb = TEMPLATE_ACTIONS[action.replace(/^template_/, '')];
  if (!action.startsWith('template_') || !verb) return label(value, EVENTS);
  return `${verb}: ${TEMPLATE_NAMES[name] ?? name} (${channel === 'sms' ? 'SMS' : 'Email'})`;
}

function label(value: string, known: Record<string, string>) {
  return known[value] ?? value.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
}

/** A readable "Browser on system" summary instead of the raw user agent. */
function device(agent: string) {
  if (!agent) return '—';
  const browser = /Edg\//.test(agent) ? 'Edge' : /OPR\//.test(agent) ? 'Opera' : /Firefox\/|FxiOS/.test(agent) ? 'Firefox'
    : /Chrome\/|CriOS/.test(agent) ? 'Chrome' : /Safari\//.test(agent) ? 'Safari' : 'Unknown browser';
  const system = /iPhone|iPad/.test(agent) ? 'iOS' : /Android/.test(agent) ? 'Android' : /Windows/.test(agent) ? 'Windows'
    : /Mac OS X/.test(agent) ? 'macOS' : /Linux/.test(agent) ? 'Linux' : '';
  return system ? `${browser} on ${system}` : browser;
}

function statusOf(error: unknown): number | undefined {
  const s = (error as { status?: unknown } | null)?.status;
  return typeof s === 'number' ? s : undefined;
}

type Props = {
  onLogout: () => void;
  loggingOut: boolean;
  onAuthLost: (message: string) => void;
};

function ProfileMenu({ onLogout, loggingOut, onSelect }: Pick<Props, 'onLogout' | 'loggingOut'> & { onSelect: () => void }) {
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
    // Escape closes only the menu, not the navigation drawer around it.
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setOpen(false); trigger.current?.focus(); }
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
        title="Superadmin"
        data-testid="button-admin-profile"
      >
        <span className="aw-avatar" aria-hidden="true"><UserRound size={18} /></span>
        <span className="aw-role">Superadmin</span>
        <ChevronUp size={16} aria-hidden="true" className="aw-chev" />
      </button>
      {open && (
        <div id="aw-profile-menu" role="menu" aria-label="Account" className="aw-menu" onKeyDown={onKey}>
          <button
            ref={(el) => { items.current[0] = el; }}
            role="menuitem" type="button" className="aw-menu-item"
            onClick={() => { setOpen(false); onSelect(); navigate('/admin/activity-logs'); }}
            data-testid="menu-activity-logs"
          >
            <History size={17} aria-hidden="true" /> Activity Logs
          </button>
          <button
            ref={(el) => { items.current[1] = el; }}
            role="menuitem" type="button" className="aw-menu-item"
            onClick={() => { setOpen(false); onSelect(); navigate('/admin/settings'); }}
            data-testid="menu-settings"
          >
            <Settings size={17} aria-hidden="true" /> Settings
          </button>
          <button
            ref={(el) => { items.current[2] = el; }}
            role="menuitem" type="button" className="aw-menu-item"
            onClick={() => { setOpen(false); onSelect(); navigate('/admin/download-logs'); }}
            data-testid="menu-download-logs"
          >
            <Download size={17} aria-hidden="true" /> Download Logs
          </button>
          <button
            ref={(el) => { items.current[3] = el; }}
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

type When = (value: string | null | undefined) => string;
type Filters = { startDate?: string; endDate?: string };

function EventsDrawer({ log, onClose, returnFocus, when }: { log: AdminLog | null; onClose: () => void; returnFocus: () => void; when: When }) {
  return (
    <Sheet open={!!log} onOpenChange={(open) => { if (!open) onClose(); }}>
      <SheetContent side="right" className="aw-drawer" data-testid="drawer-audit-events" onCloseAutoFocus={(event) => { event.preventDefault(); returnFocus(); }}>
        {log && (
          <>
            <SheetHeader className="aw-drawer-head">
              <SheetTitle className="aw-drawer-title"><Rainbow>Audit events</Rainbow></SheetTitle>
              <SheetDescription className="aw-muted">
                {log.events.length} event{log.events.length === 1 ? '' : 's'} for this session.
              </SheetDescription>
              <dl className="aw-fields aw-fields--tight aw-drawer-id">
                <div className="aw-field"><dt>User</dt><dd>{log.userName}</dd></div>
                <div className="aw-field"><dt>Started</dt><dd>{when(log.startTime)}</dd></div>
              </dl>
            </SheetHeader>
            <div className="aw-drawer-body">
              {log.events.length === 0 ? (
                <p className="aw-muted">No audit events recorded for this session.</p>
              ) : (
                <ol className="aw-events-list">
                  {log.events.map((ev) => (
                    <li key={ev.id} className={`aw-event aw-event--${ev.event === 'login' ? 'in' : ev.event === 'logout' ? 'out' : 'other'}`} data-testid={`row-event-${ev.id}`}>
                      <div className="aw-event-top">
                        <strong><Rainbow>{eventLabel(ev.event)}</Rainbow></strong>
                        <time dateTime={ev.timestamp}>{when(ev.timestamp)}</time>
                      </div>
                      {exportDateRange(ev) && (
                        <p className="aw-muted" data-testid={`text-export-date-range-${ev.id}`}>
                          Signup dates covered: {exportDateRange(ev)}
                        </p>
                      )}
                      <dl className="aw-fields aw-fields--tight">
                        <div className="aw-field"><dt>IP address</dt><dd>{ev.ip ?? '—'}</dd></div>
                        <div className="aw-field"><dt>Browser</dt><dd>{device(ev.userAgent)}</dd></div>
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

function ActivityLogs({ onAuthLost, when }: Pick<Props, 'onAuthLost'> & { when: When }) {
  const [pageSize, setPageSize] = useState(10);
  const [search, setSearch] = useState('');
  const [draftSearch, setDraftSearch] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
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
    const params: { before?: string; limit: number; startDate?: string; endDate?: string; search?: string } = { limit: pageSize };
    if (cursor) params.before = cursor;
    if (filters.startDate) params.startDate = filters.startDate;
    if (filters.endDate) params.endDate = filters.endDate;
    if (search) params.search = search;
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
  }, [cursor, filters, search, tick, pageSize]);

  useEffect(() => {
    const term = draftSearch.trim();
    if (term === search) return;
    const timer = window.setTimeout(() => { setSelected(null); setStack([undefined]); setSearch(term); }, 300);
    return () => window.clearTimeout(timer);
  }, [draftSearch, search]);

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
          <h1 id="aw-logs-heading" ref={headingRef} tabIndex={-1}><Rainbow>Activity Logs</Rainbow></h1>
          <p className="aw-muted">Superadmin sign-in, waitlist viewing, export, communication settings and template history.</p>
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

      <form id="aw-date-filters" className="aw-filters" hidden={!filtersOpen} onSubmit={apply} noValidate aria-label="Filter by session start date">
        <div className="aw-filter-field">
          <label htmlFor="aw-start">From (session start)</label>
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

      <div className="lm-toolbar">
        <div className="im-search" role="search">
          <label htmlFor="aw-log-search" className="visually-hidden">Search activity logs</label>
          <span className="im-search-field">
            <Search size={15} aria-hidden="true" />
            <input id="aw-log-search" ref={searchRef} type="search" className="lm-input" placeholder="Search activity logs"
              value={draftSearch} maxLength={200} onChange={(e) => setDraftSearch(e.target.value)} data-testid="input-search-logs" />
            {draftSearch && <button type="button" className="im-search-clear" aria-label="Clear log search" data-testid="button-clear-search-logs"
              onClick={() => { setDraftSearch(''); setSearch(''); setStack([undefined]); searchRef.current?.focus(); }}>
              <X size={15} aria-hidden="true" />
            </button>}
          </span>
        </div>
      </div>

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
            <p>{search ? 'No sessions match your search.' : filtered ? 'No sessions started in that date range.' : page > 1 ? 'No more sessions.' : 'No sessions have been recorded yet.'}</p>
          </div>
        )}
        {(loading || (state.kind === 'ok' && state.items.length > 0)) && (
          <div className="aw-table-wrap" role="region" aria-label="Session history table" tabIndex={0}>
            <table className="aw-table">
              <thead>
                <tr>
                  <th scope="col">Sr. No.</th>
                  <th scope="col">User</th>
                  <th scope="col">Status</th>
                  <th scope="col">Started</th>
                  <th scope="col">Last activity</th>
                  <th scope="col">Stopped</th>
                  <th scope="col">Stop reason</th>
                  <th scope="col"><span className="visually-hidden">Audit events</span></th>
                </tr>
              </thead>
              <tbody>
                {loading
                  ? [0, 1, 2, 3].map((i) => (
                    <tr key={i} className="aw-skel-row" aria-hidden="true">{Array.from({ length: 8 }, (_, j) => <td key={j}><i /></td>)}</tr>
                  ))
                  : state.kind === 'ok' && state.items.map((log, index) => (
                    <tr key={log.sessionId} data-testid={`row-session-${log.sessionId}`}>
                      <td>{(page - 1) * pageSize + index + 1}</td>
                      <td><span className="aw-user">{log.userName}</span></td>
                      <td><span className={`aw-pill ${log.stopTime ? '' : 'aw-pill--live'}`}>{log.stopTime ? 'Ended' : 'Open'}</span></td>
                      <td>{when(log.startTime)}</td>
                      <td>{when(log.lastActivity)}</td>
                      <td>{when(log.stopTime)}</td>
                      <td className="aw-reason-cell">{log.stopReason ? label(log.stopReason, REASONS) : '—'}</td>
                      <td>
                        <button type="button" className="aw-btn aw-btn--sm aw-act aw-act--events" onClick={(event) => { eventsTrigger.current = event.currentTarget; setSelected(log); }}
                          aria-label={`View ${log.events.length} audit events for the session started ${when(log.startTime)}`} data-testid={`button-events-${log.sessionId}`}>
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

      <TablePager id="logs" label="Activity log pages" page={page} pageSize={pageSize} disabled={loading}
        onPageSize={(size) => { setSelected(null); setStack([undefined]); setPageSize(size); }}
        onPrevious={() => go((s) => s.slice(0, -1))}
        onNext={() => { if (state.kind === 'ok' && state.next) { const n = state.next; go((s) => [...s, n]); } }}
        previousDisabled={page <= 1 || loading} nextDisabled={state.kind !== 'ok' || !state.next} />

      <EventsDrawer when={when} log={selected} onClose={() => setSelected(null)} returnFocus={() => { if (eventsTrigger.current?.isConnected) eventsTrigger.current.focus(); }} />
    </section>
  );
}

type SidebarProps = Pick<Props, 'onLogout' | 'loggingOut'> & { open: boolean; onClose: () => void; path: string; collapsed: boolean; onCollapse: () => void };

function Sidebar({ open, onClose, path, collapsed, onCollapse, onLogout, loggingOut }: SidebarProps) {
  // Coin Plan Master keeps its address under /admin/masters but is a main menu item.
  const inMasters = path.startsWith('/admin/masters') && path !== '/admin/masters/coin-plans';
  const [mastersOpen, setMastersOpen] = useState(inMasters);
  useEffect(() => { if (inMasters) setMastersOpen(true); }, [inMasters]);
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (open) close.current?.focus(); }, [open]);
  const dismiss = () => { onClose(); document.getElementById('aw-side-toggle')?.focus(); };
  return (
    <>
      <div className={`aw-side-scrim${open ? ' is-open' : ''}`} onClick={onClose} aria-hidden="true" />
      <div id="aw-sidebar" className={`aw-side${open ? ' is-open' : ''}`}
        onKeyDown={(e) => { if (e.key === 'Escape' && open) dismiss(); }}>
        <div className="aw-side-head">
          <Link href="/admin" className="aw-logo" aria-label="HABLAR admin home" data-testid="link-admin-home" onClick={onClose}>
            <BrandLogo src={`${import.meta.env.BASE_URL}brand/hablar-logo-transparent.png`} alt="HABLAR" />
          </Link>
          <button ref={close} type="button" className="aw-side-close" onClick={dismiss} aria-label="Close navigation" data-testid="button-close-sidebar">
            <X size={20} aria-hidden="true" />
          </button>
        </div>
        <button type="button" className="aw-side-collapse" onClick={onCollapse} aria-expanded={!collapsed}
          aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} data-testid="button-collapse-sidebar">
          {collapsed ? <ChevronRight size={17} aria-hidden="true" /> : <ChevronLeft size={17} aria-hidden="true" />}
        </button>
        <nav className="aw-side-scroll" aria-label="Admin navigation">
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
              <Link href="/admin/masters/coin-plans" onClick={onClose}
                className={`aw-side-item${path === '/admin/masters/coin-plans' ? ' is-active' : ''}`}
                aria-current={path === '/admin/masters/coin-plans' ? 'page' : undefined} title="Coin Plan Master" data-testid="link-nav-coin-plans">
                <IndianRupee size={17} aria-hidden="true" /> <span className="aw-side-text">Coin Plan Master</span>
              </Link>
            </li>
            <li>
              <Link href="/admin/agents" onClick={onClose}
                className={`aw-side-item${path === '/admin/agents' ? ' is-active' : ''}`}
                aria-current={path === '/admin/agents' ? 'page' : undefined} title="Agents" data-testid="link-nav-agents">
                <Headphones size={17} aria-hidden="true" /> <span className="aw-side-text">Agents</span>
              </Link>
            </li>
            <li>
              <Link href="/admin/training" onClick={onClose}
                className={`aw-side-item${path === '/admin/training' ? ' is-active' : ''}`}
                aria-current={path === '/admin/training' ? 'page' : undefined} title="Training" data-testid="link-nav-training">
                <GraduationCap size={17} aria-hidden="true" /> <span className="aw-side-text">Training</span>
              </Link>
            </li>
            <li>
              <Link href="/admin/listeners" onClick={onClose}
                className={`aw-side-item${path === '/admin/listeners' ? ' is-active' : ''}`}
                aria-current={path === '/admin/listeners' ? 'page' : undefined} title="Callers" data-testid="link-nav-listeners">
                <Ear size={17} aria-hidden="true" /> <span className="aw-side-text">Callers</span>
              </Link>
            </li>
            <li>
              <Link href="/admin/waitlist" onClick={onClose}
                className={`aw-side-item${path === '/admin/waitlist' ? ' is-active' : ''}`}
                aria-current={path === '/admin/waitlist' ? 'page' : undefined} title="Waitlist" data-testid="link-nav-waitlist">
                <Contact size={17} aria-hidden="true" /> <span className="aw-side-text">Waitlist</span>
              </Link>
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
        <ProfileMenu onLogout={onLogout} loggingOut={loggingOut} onSelect={onClose} />
      </div>
    </>
  );
}

export function AdminWorkspace({ onLogout, loggingOut, onAuthLost }: Props) {
  const [location] = useLocation();
  const path = location.replace(/\/$/, '');
  const isLogs = path === '/admin/activity-logs';
  const isLanguages = path === '/admin/masters/languages';
  const isIssues = path === '/admin/masters/issues';
  const isPlans = path === '/admin/masters/coin-plans';
  const isSettings = path === '/admin/settings' || path.startsWith('/admin/settings/');
  const isAgents = path === '/admin/agents';
  const isWaitlist = path === '/admin/waitlist';
  const isTraining = path === '/admin/training';
  const isListeners = path === '/admin/listeners';
  const isDownloads = path === '/admin/download-logs';
  const [display, setDisplay] = useState<DisplaySettings>(DEFAULT_DISPLAY);
  useEffect(() => {
    const ctrl = new AbortController();
    getSystemSettings({ credentials: 'same-origin', signal: ctrl.signal })
      .then((data) => { if (!ctrl.signal.aborted && data.timezone) setDisplay(data); })
      .catch(() => { /* keep the defaults; the page requests report sign-out */ });
    return () => ctrl.abort();
  }, []);
  const when = useCallback((value: string | null | undefined) => formatDateTime(value, display), [display]);
  const day = useCallback((value: string) => formatDate(value, display), [display]);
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
      <button id="aw-side-toggle" type="button" className="aw-side-toggle" aria-controls="aw-sidebar" aria-expanded={sideOpen}
        aria-label="Open navigation" onClick={() => setSideOpen(true)} data-testid="button-toggle-sidebar">
        <Menu size={20} aria-hidden="true" />
      </button>
      <div className={`aw-body${collapsed ? ' aw-body--collapsed' : ''}`}>
        <Sidebar open={sideOpen} onClose={() => setSideOpen(false)} path={path}
          collapsed={collapsed} onCollapse={() => setCollapsed((v) => !v)}
          onLogout={onLogout} loggingOut={loggingOut} />
        <main className={`aw-main${isLogs || isLanguages || isIssues || isPlans || isSettings || isAgents || isListeners || isWaitlist || isDownloads || isTraining ? ' aw-main--wide' : ''}`} id="admin-main" tabIndex={-1}>
          {isLogs ? <ActivityLogs onAuthLost={onAuthLost} when={when} />
            : isSettings ? <SettingsPage onAuthLost={onAuthLost} onSaved={setDisplay} when={when} />
            : isLanguages ? <LanguageMaster onAuthLost={onAuthLost} when={when} />
            : isIssues ? <IssueMaster onAuthLost={onAuthLost} when={when} />
            : isPlans ? <PlanMaster onAuthLost={onAuthLost} when={when} />
            : isAgents ? <AgentMaster onAuthLost={onAuthLost} when={when} />
            : isTraining ? <TrainingMaster onAuthLost={onAuthLost} when={when} />
            : isListeners ? <ListenerList onAuthLost={onAuthLost} when={when} day={day} />
            : isWaitlist ? <WaitlistContacts onAuthLost={onAuthLost} when={when} />
            : isDownloads ? <DownloadLogs onAuthLost={onAuthLost} when={when} />
            : <h1 className="visually-hidden" id="admin-heading">HABLAR admin</h1>}
        </main>
      </div>
    </div>
  );
}
