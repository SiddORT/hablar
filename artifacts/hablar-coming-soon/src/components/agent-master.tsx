import { useCallback, useEffect, useRef, useState } from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import * as AlertPrimitive from '@radix-ui/react-alert-dialog';
import {
  getAgents, createAgent, updateAgent, setAgentStatus, sendAgentInvitation,
  resendExpiredAgentInvitations, getAdminSession,
  type Agent, type AgentInput, type AgentPage, type BulkAgentInvitationItemResult,
} from '@workspace/api-client-react';
import { BadgeCheck, GraduationCap, Headphones, Mail, Pencil, Plus, Power, RefreshCw, Search, X } from 'lucide-react';
import { AgentForm, formatMobile } from '@/components/agent-form';
import { AgentReviewDrawer } from '@/components/agent-review-drawer';
import { DialogHeading } from '@/components/admin-dialogs';
import { RowActions } from '@/components/row-actions';
import { TablePager } from '@/components/table-pager';
import { AuditCell } from '@/components/audit-cell';
import { Rainbow } from '@/components/rainbow-text';
import { AssignDialog, WHY_ACTIVE, type AssignAgent } from '@/components/training/assign-dialog';

type Filter = 'All' | 'Active' | 'Inactive';
const WRITE = { headers: { 'X-Hablar-Intent': 'admin' }, credentials: 'same-origin' as const };
const READ = { credentials: 'same-origin' as const };

function statusOf(error: unknown): number | undefined {
  const s = (error as { status?: unknown } | null)?.status;
  return typeof s === 'number' ? s : undefined;
}

type Editing = { mode: 'add' } | { mode: 'edit'; agent: Agent } | null;
type Props = { onAuthLost: (message: string) => void; when: (value: string) => string };

export function AgentMaster({ onAuthLost, when }: Props) {
  const [filter, setFilter] = useState<Filter>('All');
  const [invitationExpired, setInvitationExpired] = useState(false);
  const [search, setSearch] = useState('');
  const [draftSearch, setDraftSearch] = useState('');
  const [pageSize, setPageSize] = useState(10);
  const [page, setPage] = useState(1);
  const [tick, setTick] = useState(0);
  const [state, setState] = useState<{ kind: 'loading'; prev?: AgentPage } | { kind: 'error'; message: string } | { kind: 'ok'; data: AgentPage }>({ kind: 'loading' });
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [editing, setEditing] = useState<Editing>(null);
  const [saving, setSaving] = useState(false);
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const [sendingIds, setSendingIds] = useState<Set<string>>(new Set());
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [confirmingBulk, setConfirmingBulk] = useState(false);
  const [bulkSending, setBulkSending] = useState(false);
  const [assigning, setAssigning] = useState<AssignAgent[] | null>(null);
  const [reviewing, setReviewing] = useState<Agent | null>(null);
  const [bulkResults, setBulkResults] = useState<Array<BulkAgentInvitationItemResult & { name: string }> | null>(null);
  const bulkBusy = useRef(false);
  const pendingIds = useRef(new Set<string>());
  const busy = useRef(false);
  const mounted = useRef(true);
  const authRef = useRef(onAuthLost);
  authRef.current = onAuthLost;
  const returnTo = useRef<HTMLElement | null>(null);
  const addBtn = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  useEffect(() => {
    const term = draftSearch.trim();
    if (term === search) return;
    const timer = window.setTimeout(() => { setSearch(term); setPage(1); }, 300);
    return () => window.clearTimeout(timer);
  }, [draftSearch, search]);

  useEffect(() => {
    const ctrl = new AbortController();
    setState((s) => ({ kind: 'loading', prev: s.kind === 'ok' ? s.data : s.kind === 'loading' ? s.prev : undefined }));
    getAgents({
      page, pageSize,
      ...(filter !== 'All' ? { status: filter } : {}),
      ...(invitationExpired ? { invitationExpired: true } : {}),
      ...(search ? { search } : {}),
    }, { ...READ, signal: ctrl.signal })
      .then((data) => {
        if (ctrl.signal.aborted) return;
        setState({ kind: 'ok', data });
        if (data.page !== page) setPage(data.page);
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        const s = statusOf(err);
        if (s === 401 || s === 403) { authRef.current('You were signed out. Please sign in again.'); return; }
        setState({ kind: 'error', message: err instanceof TypeError ? 'The connection was interrupted.' : 'We could not load agents.' });
      });
    return () => ctrl.abort();
  }, [page, pageSize, filter, invitationExpired, search, tick]);

  useEffect(() => { setSelectedIds(new Set()); }, [page, pageSize, filter, invitationExpired, search, tick]);

  const refresh = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    const onVis = () => { if (document.visibilityState === 'visible' && !busy.current) refresh(); };
    window.addEventListener('focus', onVis);
    document.addEventListener('visibilitychange', onVis);
    return () => { window.removeEventListener('focus', onVis); document.removeEventListener('visibilitychange', onVis); };
  }, [refresh]);

  /** Returns a user message, or null if auth was lost and handled. */
  async function explain(err: unknown, fallback: string): Promise<string | null> {
    const s = statusOf(err);
    const detail = (err as { data?: { detail?: unknown } }).data?.detail;
    if (s === 401) { authRef.current('Your session ended. Please sign in again.'); return null; }
    if (s === 403) {
      try { await getAdminSession(READ); } catch (e) {
        if (statusOf(e) === 401 || statusOf(e) === 403) { authRef.current('Your session ended. Please sign in again.'); return null; }
      }
      return 'This change was blocked by write protection. Nothing was saved.';
    }
    if ((s === 409 || s === 422) && typeof detail === 'string') return detail;
    if (s === 404) return 'That agent no longer exists. The list has been refreshed.';
    if (err instanceof TypeError) return 'The connection was interrupted. Nothing was confirmed as saved.';
    return fallback;
  }

  function open(origin: HTMLElement, next: Editing) {
    returnTo.current = origin;
    setEditing(next);
  }

  async function save(input: AgentInput) {
    if (busy.current || !editing) return null;
    busy.current = true; setSaving(true);
    try {
      if (editing.mode === 'add') await createAgent(input, WRITE);
      else await updateAgent(editing.agent.id, input, WRITE);
      if (!mounted.current) return null;
      setNotice({ kind: 'success', text: editing.mode === 'add' ? `Added ${input.name} as Active.` : `Saved ${input.name}.` });
      setEditing(null);
      refresh();
      return null;
    } catch (err) {
      const msg = await explain(err, 'The agent could not be saved.');
      if (!mounted.current) return null;
      if (statusOf(err) === 404) {
        if (msg) setNotice({ kind: 'error', text: msg });
        returnTo.current = addBtn.current;
        setEditing(null); refresh();
        return null;
      }
      return msg;
    } finally {
      busy.current = false;
      if (mounted.current) setSaving(false);
    }
  }

  async function toggle(agent: Agent) {
    if (pendingIds.current.has(agent.id)) return;
    pendingIds.current.add(agent.id);
    setBusyIds((s) => new Set(s).add(agent.id));
    const next = agent.status === 'Active' ? 'Inactive' : 'Active';
    try {
      await setAgentStatus(agent.id, { status: next }, WRITE);
      if (!mounted.current) return;
      setNotice({ kind: 'success', text: `${agent.name} is now ${next}.` });
      refresh();
    } catch (err) {
      const msg = await explain(err, 'The status could not be changed.');
      if (!mounted.current) return;
      if (msg) setNotice({ kind: 'error', text: msg });
      refresh();
    } finally {
      pendingIds.current.delete(agent.id);
      if (mounted.current) setBusyIds((s) => { const n = new Set(s); n.delete(agent.id); return n; });
    }
  }

  async function invite(agent: Agent) {
    if (pendingIds.current.has(agent.id)) return;
    pendingIds.current.add(agent.id);
    setBusyIds((s) => new Set(s).add(agent.id));
    setSendingIds((s) => new Set(s).add(agent.id));
    setNotice(null);
    try {
      const result = await sendAgentInvitation(agent.id, WRITE);
      if (!mounted.current) return;
      setNotice({ kind: result.sent ? 'success' : 'error', text: `${agent.name}: ${result.message}` });
      refresh();
    } catch (err) {
      const msg = await explain(err, 'The invitation could not be sent.');
      if (!mounted.current) return;
      if (msg) setNotice({ kind: 'error', text: msg });
      refresh();
    } finally {
      pendingIds.current.delete(agent.id);
      if (mounted.current) {
        const without = (s: Set<string>) => { const n = new Set(s); n.delete(agent.id); return n; };
        setBusyIds(without);
        setSendingIds(without);
      }
    }
  }

  async function resendSelected() {
    if (bulkBusy.current) return;
    const targets = items.filter((agent) => selectedIds.has(agent.id)
      && agent.status === 'Active' && agent.invitationExpired);
    if (!targets.length) {
      setConfirmingBulk(false);
      setSelectedIds(new Set());
      return;
    }
    bulkBusy.current = true;
    setBulkSending(true);
    setNotice(null);
    setBulkResults(null);
    try {
      const response = await resendExpiredAgentInvitations({ ids: targets.map((agent) => agent.id) }, WRITE);
      if (!mounted.current) return;
      const names = new Map(targets.map((agent) => [agent.id, agent.name]));
      const results = response.results.map((result) => ({ ...result, name: names.get(result.id) ?? 'Unknown agent' }));
      const succeeded = results.filter((result) => result.sent).length;
      const failed = results.length - succeeded;
      setBulkResults(results);
      setSelectedIds(new Set());
      setConfirmingBulk(false);
      setNotice({
        kind: failed ? 'error' : 'success',
        text: failed
          ? `${succeeded} of ${results.length} invitation emails were accepted. ${failed} failed; see each result below.`
          : `Invitation emails were accepted for all ${succeeded} selected agents.`,
      });
      refresh();
    } catch (err) {
      const msg = err instanceof TypeError
        ? 'The connection was interrupted. Some invitation emails may have been sent; check Activity Logs before retrying.'
        : await explain(err, 'The bulk invitation results could not be confirmed.');
      if (mounted.current && msg) setNotice({ kind: 'error', text: msg });
    } finally {
      bulkBusy.current = false;
      if (mounted.current) setBulkSending(false);
    }
  }

  const data = state.kind === 'ok' ? state.data : state.kind === 'loading' ? state.prev : undefined;
  const loading = state.kind === 'loading';
  const showSkeleton = loading && !data;
  const items = data?.items ?? [];
  const curPage = data?.page ?? page;
  const totalPages = Math.max(1, data?.totalPages ?? 1);
  const startRow = (curPage - 1) * (data?.pageSize ?? pageSize);
  const chosenForTraining = items.filter((agent) => agent.status === 'Active' && selectedIds.has(agent.id));
  const eligibleItems = invitationExpired
    ? items.filter((agent) => agent.status === 'Active' && agent.invitationExpired)
    : [];
  const selectedEligibleCount = eligibleItems.filter((agent) => selectedIds.has(agent.id)).length;
  const allEligibleSelected = eligibleItems.length > 0 && selectedEligibleCount === eligibleItems.length;

  return (
    <section className="lm" aria-labelledby="ag-heading">
      <div className="aw-logs-head">
        <div>
          <span className="section-kicker">Listeners</span>
          <h1 id="ag-heading" tabIndex={-1}><Rainbow>Agents</Rainbow></h1>
          <p className="aw-muted">Self-registered agents start Inactive. Agents you add start Active.</p>
        </div>
        <div className="aw-logs-actions">
          <button type="button" className="aw-btn" onClick={refresh} disabled={loading} data-testid="button-refresh-agents">
            <RefreshCw size={16} aria-hidden="true" className={loading ? 'aw-spin' : undefined} /> Refresh
          </button>
          <button ref={addBtn} type="button" className="aw-btn aw-btn--primary" onClick={(e) => open(e.currentTarget, { mode: 'add' })} data-testid="button-add-agent">
            <Plus size={16} aria-hidden="true" /> Add agent
          </button>
        </div>
      </div>

      <div className="lm-toolbar">
        <div className="lm-seg" role="radiogroup" aria-label="Filter by status">
          {(['All', 'Active', 'Inactive'] as Filter[]).map((f) => (
            <button key={f} type="button" role="radio" aria-checked={filter === f}
              className={`lm-seg-btn${filter === f ? ' is-on' : ''}`}
              tabIndex={filter === f ? 0 : -1}
              onKeyDown={(e) => {
                const all: Filter[] = ['All', 'Active', 'Inactive'];
                const i = all.indexOf(f);
                if (['ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
                  e.preventDefault();
                  const n = all[(i + (e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : 2)) % 3];
                  setFilter(n); setPage(1);
                  (e.currentTarget.parentElement?.children[all.indexOf(n)] as HTMLElement | undefined)?.focus();
                }
              }}
              onClick={() => { setFilter(f); setPage(1); }} data-testid={`filter-${f.toLowerCase()}`}>{f}</button>
          ))}
        </div>
        <div className="lm-seg" role="group" aria-label="Filter by invitation">
          <button type="button" className={`lm-seg-btn${invitationExpired ? ' is-on' : ''}`}
            aria-pressed={invitationExpired}
            onClick={() => { setInvitationExpired((value) => !value); setPage(1); }}
            data-testid="filter-invitation-expired">Needs new invitation</button>
        </div>
        {data && <span className="aw-muted" data-testid="text-agent-total">{data.total} agent{data.total === 1 ? '' : 's'}</span>}
        {invitationExpired && (
          <div className="ag-bulk-controls" aria-label="Bulk invitation actions">
            <span className="aw-muted" data-testid="text-selected-invitation-count">
              {selectedEligibleCount} selected
            </span>
            <button type="button" className="aw-btn" disabled={!eligibleItems.length || loading || bulkSending}
              onClick={() => setSelectedIds(allEligibleSelected
                ? new Set()
                : new Set(eligibleItems.map((agent) => agent.id)))}
              data-testid="button-select-expired-agents">
              {allEligibleSelected ? 'Clear page selection' : 'Select eligible on page'}
            </button>
            <button type="button" className="aw-btn aw-btn--primary"
              disabled={!selectedEligibleCount || loading || bulkSending}
              onClick={() => setConfirmingBulk(true)} data-testid="button-resend-selected-invitations">
              {bulkSending ? 'Sending…' : `Resend selected (${selectedEligibleCount})`}
            </button>
          </div>
        )}
        <form className="im-search" role="search" aria-label="Search agents" onSubmit={(event) => {
          event.preventDefault();
          const value = draftSearch.trim();
          setDraftSearch(value); setPage(1);
          if (value === search) refresh(); else setSearch(value);
        }}>
          <label htmlFor="ag-search" className="visually-hidden">Search agents</label>
          <span className="im-search-field">
            <Search size={15} aria-hidden="true" />
            <input id="ag-search" ref={searchRef} type="search" className="lm-input" value={draftSearch} maxLength={200}
              placeholder="Search name, email, mobile, city, state or country" onChange={(event) => setDraftSearch(event.target.value)} data-testid="input-search-agents" />
            {draftSearch && <button type="button" className="im-search-clear" aria-label="Clear agent search" data-testid="button-clear-search-agents"
              onClick={() => { setSearch(''); setDraftSearch(''); setPage(1); searchRef.current?.focus(); }}>
              <X size={15} aria-hidden="true" />
            </button>}
          </span>
        </form>
      </div>

      <div aria-live="polite" className="lm-notice-slot">
        {notice && (
          <p className={`form-status ${notice.kind === 'success' ? 'form-status--success' : 'form-status--error'} lm-notice`} role={notice.kind === 'error' ? 'alert' : 'status'} data-testid="text-agent-notice">
            <span>{notice.text}</span>
            <button type="button" className="lm-x" onClick={() => setNotice(null)} aria-label="Dismiss message"><X size={15} aria-hidden="true" /></button>
          </p>
        )}
      </div>

      <div className="ag-bulk-controls ag-training-controls" role="group" aria-label="Training actions">
        <span className="aw-muted" data-testid="text-selected-training-count">{chosenForTraining.length} selected</span>
        <button type="button" className="aw-btn" disabled={!chosenForTraining.length || loading}
          onClick={() => setAssigning(chosenForTraining.map(({ id, name }) => ({ id, name })))} data-testid="button-assign-selected-training">
          <GraduationCap size={14} aria-hidden="true" /> Assign training
        </button>
        <span className="aw-muted">{WHY_ACTIVE}</span>
      </div>

      {bulkResults && (
        <section className="ag-bulk-results" aria-label="Bulk invitation results"
          data-testid="bulk-invitation-results">
          <h2>Invitation results</h2>
          <ul>
            {bulkResults.map((result) => (
              <li key={result.id} data-testid={`bulk-invitation-result-${result.id}`}>
                <strong>{result.name}:</strong> {result.sent ? 'Sent' : 'Failed'} — {result.message}
              </li>
            ))}
          </ul>
        </section>
      )}

      <div aria-busy={loading}>
        {loading && <span className="visually-hidden" role="status">Loading agents</span>}
        {state.kind === 'error' && (
          <div className="aw-state" role="alert">
            <p>{state.message}</p>
            <button type="button" className="aw-btn" onClick={refresh} data-testid="button-retry-agents">Try again</button>
          </div>
        )}
        {state.kind === 'ok' && items.length === 0 && (
          <div className="aw-state" data-testid="text-agents-empty">
            <Headphones size={28} aria-hidden="true" />
            <p>{invitationExpired && (search || filter !== 'All')
              ? 'No agents match these filters.'
              : invitationExpired
                ? 'No agents need a new invitation.'
              : search
                ? 'No agents match your search.'
                : filter === 'All' ? 'No agents yet.' : `No ${filter.toLowerCase()} agents.`}</p>
          </div>
        )}
        {(showSkeleton || items.length > 0) && (
          <div className={`aw-table-wrap${loading ? ' lm-stale' : ''}`} role="region" aria-label="Agents table" tabIndex={0}>
            <table className="aw-table lm-table mt-table ag-table">
              <colgroup>
                <col className="ag-col-select" />
                <col className="mt-sr" />
                <col className="ag-col-name" />
                <col className="ag-col-mobile" />
                <col className="ag-col-location" />
                <col className="mt-audit" />
                <col className="mt-audit" />
                <col className="ag-col-since" />
                <col className="mt-status" />
                <col className="ag-col-listener" />
                <col className="mt-action" />
              </colgroup>
              <thead>
                <tr>
                  <th scope="col">Select</th>
                  <th scope="col">Sr. No.</th>
                  <th scope="col">Name</th>
                  <th scope="col">Mobile</th>
                  <th scope="col">Location</th>
                  <th scope="col" className="aw-audit-h">Created details</th>
                  <th scope="col" className="aw-audit-h">Updated details</th>
                  <th scope="col">Agent since</th>
                  <th scope="col">Status</th>
                  <th scope="col">Listener</th>
                  <th scope="col" className="lm-act-h">Action</th>
                </tr>
              </thead>
              <tbody>
                {showSkeleton
                  ? [0, 1, 2, 3, 4].map((i) => <tr key={i} className="aw-skel-row" aria-hidden="true">{Array.from({ length: 11 }, (_, j) => <td key={j}><i /></td>)}</tr>)
                  : items.map((agent, i) => {
                    const rowBusy = busyIds.has(agent.id);
                    const sending = sendingIds.has(agent.id);
                    const saving = rowBusy && !sending;
                    return (
                      <tr key={agent.id} data-testid={`row-agent-${agent.id}`}>
                        <td className="ag-select-cell">
                          <input type="checkbox" checked={selectedIds.has(agent.id)}
                            disabled={agent.status !== 'Active' || loading || bulkSending || rowBusy}
                            title={agent.status !== 'Active' ? WHY_ACTIVE : undefined}
                            aria-label={`Select ${agent.name}`}
                            data-testid={invitationExpired && agent.invitationExpired && agent.status === 'Active'
                              ? `checkbox-resend-agent-${agent.id}` : `checkbox-select-agent-${agent.id}`}
                            onChange={(event) => setSelectedIds((current) => {
                              const next = new Set(current);
                              if (event.target.checked) next.add(agent.id);
                              else next.delete(agent.id);
                              return next;
                            })} />
                        </td>
                        <td className="lm-sr">{startRow + i + 1}</td>
                        <td className="lm-name ag-name">
                          <span className="ag-agent-name">{agent.name}</span>
                          <span className="aw-sub ag-email">{agent.email}</span>
                        </td>
                        <td className="ag-mobile">{formatMobile(agent.mobile, agent.mobileCountry)}</td>
                        <td className="ag-location">
                          {agent.city && <span>{agent.city}</span>}
                          {agent.state && <span className="aw-sub">State: {agent.state}</span>}
                          {agent.country && <span className="aw-sub">Country: {agent.country}</span>}
                          {!agent.city && !agent.state && !agent.country && '—'}
                        </td>
                        <AuditCell by={agent.createdBy} at={agent.createdAt} when={when} />
                        <AuditCell by={agent.updatedBy} at={agent.updatedAt} when={when} />
                        <td className="ag-since" data-testid={`since-agent-${agent.id}`}>
                          {([['Added', agent.createdAt], ['Invited', agent.lastInvitedAt], ['Password set', agent.passwordSetAt]] as const).map(([label, at]) => (
                            <div key={label}><span className="ag-since-label">{label}:</span> {at ? when(at) : '—'}</div>
                          ))}
                          {agent.invitationExpiresAt && (
                            <div data-testid={`invitation-expiry-${agent.id}`}>
                              <span className="ag-since-label ag-expiry-label">Invitation expires:</span> {when(agent.invitationExpiresAt)}
                            </div>
                          )}
                          {agent.invitationExpiringSoon && (
                            <span className="aw-pill ag-invitation-expiring" role="status"
                              title="The unused invitation link expires within 24 hours."
                              data-testid={`status-invitation-expiring-${agent.id}`}>
                              Invitation expires soon
                            </span>
                          )}
                          {agent.invitationExpired && (
                            <span className="aw-pill ag-invitation-expired" role="status"
                              title="The unused invitation link has expired."
                              data-testid={`status-invitation-expired-${agent.id}`}>
                              Invitation expired
                            </span>
                          )}
                        </td>
                        <td><span className={`aw-pill ${agent.status === 'Active' ? 'aw-pill--live' : ''}`} data-testid={`status-agent-${agent.id}`}>{agent.status}</span></td>
                        <td><span className={`aw-pill ${agent.qualification === 'Qualified' ? 'aw-pill--live' : ''}`} data-testid={`qualification-agent-${agent.id}`}>{agent.qualification ?? 'Not decided'}</span></td>
                        <td>
                          <RowActions disabled={rowBusy || loading || bulkSending} menuLabel={`Actions for ${agent.name}`} menuTestId={`button-actions-agent-${agent.id}`}
                            actions={[
                              ...(agent.status === 'Active' ? [{
                                id: 'invite', tone: 'events' as const, icon: Mail, busy: sending, testId: `button-invite-agent-${agent.id}`,
                                label: sending ? 'Sending…' : agent.lastInvitedAt ? 'Resend invitation' : 'Send invitation',
                                ariaLabel: `${agent.lastInvitedAt ? 'Resend' : 'Send'} invitation to ${agent.name}`,
                                onSelect: () => void invite(agent),
                              }] : []),
                              ...(agent.status === 'Active' ? [{
                                id: 'training', tone: 'events' as const, icon: GraduationCap, label: 'Assign training',
                                ariaLabel: `Assign training to ${agent.name}`, testId: `button-training-agent-${agent.id}`,
                                onSelect: () => setAssigning([{ id: agent.id, name: agent.name }]),
                              }] : []),
                              {
                                id: 'review', tone: 'events', icon: BadgeCheck, label: 'Qualification & call',
                                ariaLabel: `Qualification and video call for ${agent.name}`, testId: `button-review-agent-${agent.id}`,
                                onSelect: (origin) => { returnTo.current = origin; setReviewing(agent); },
                              },
                              {
                                id: 'edit', tone: 'edit', icon: Pencil, label: 'Edit', ariaLabel: `Edit ${agent.name}`, testId: `button-edit-agent-${agent.id}`,
                                onSelect: (origin) => open(origin, { mode: 'edit', agent }),
                              },
                              {
                                id: 'toggle', tone: agent.status === 'Active' ? 'off' : 'on', icon: Power, busy: saving, testId: `button-toggle-agent-${agent.id}`,
                                label: saving ? 'Saving…' : agent.status === 'Active' ? 'Deactivate' : 'Activate',
                                ariaLabel: `${agent.status === 'Active' ? 'Deactivate' : 'Activate'} ${agent.name}`,
                                onSelect: () => void toggle(agent),
                              },
                            ]} />
                        </td>
                      </tr>
                    );
                  })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <TablePager id="agents" label="Agent pages" page={curPage} pageSize={pageSize}
        onPageSize={(size) => { setPageSize(size); setPage(1); }}
        onPrevious={() => setPage(curPage - 1)} onNext={() => setPage(curPage + 1)}
        previousDisabled={curPage <= 1 || loading} nextDisabled={curPage >= totalPages || loading} />

      <DialogPrimitive.Root open={!!editing} onOpenChange={(o) => { if (!o && !busy.current) setEditing(null); }}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="lm-overlay" />
          <DialogPrimitive.Content className="lm-dialog ag-dialog" data-testid="dialog-agent"
            onCloseAutoFocus={(e) => {
              e.preventDefault();
              requestAnimationFrame(() => (returnTo.current?.isConnected ? returnTo.current : addBtn.current)?.focus());
            }}
            onEscapeKeyDown={(e) => { if (busy.current) e.preventDefault(); }}
            onPointerDownOutside={(e) => { if (busy.current) e.preventDefault(); }}>
            <DialogHeading icon={editing?.mode === 'edit' ? Pencil : Plus} tone={editing?.mode === 'edit' ? 'edit' : 'add'}
              title={editing?.mode === 'edit' ? 'Edit agent' : 'Add agent'}>
              {editing?.mode === 'edit' ? 'Update the agent’s details. Status is unchanged.' : 'Agents you add start as Active.'}
            </DialogHeading>
            {editing && <AgentForm inDialog agent={editing.mode === 'edit' ? editing.agent : undefined} onSubmit={save} actions={(submitting) => (
              <>
                <DialogPrimitive.Close asChild>
                  <button type="button" className="aw-btn" disabled={submitting} data-testid="button-cancel-agent">Cancel</button>
                </DialogPrimitive.Close>
                <button type="submit" className="aw-btn aw-btn--primary" disabled={submitting} data-testid="button-save-agent">
                  {submitting ? 'Saving…' : editing.mode === 'edit' ? 'Save changes' : 'Add agent'}
                </button>
              </>
            )} />}
            <DialogPrimitive.Close className="lm-close" aria-label="Close" disabled={saving}><X size={18} aria-hidden="true" /></DialogPrimitive.Close>
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>

      {reviewing && <AgentReviewDrawer agent={reviewing} when={when} onAuthLost={onAuthLost} onChanged={refresh}
        onClose={() => { setReviewing(null); requestAnimationFrame(() => returnTo.current?.focus()); }} />}

      <AssignDialog agents={assigning} onAuthLost={onAuthLost} onClose={() => setAssigning(null)}
        onAssigned={() => setSelectedIds(new Set())} />

      <AlertPrimitive.Root open={confirmingBulk} onOpenChange={(open) => {
        if (!open && !bulkSending) setConfirmingBulk(false);
      }}>
        <AlertPrimitive.Portal>
          <AlertPrimitive.Overlay className="lm-overlay" />
          <AlertPrimitive.Content className="lm-dialog" data-testid="dialog-bulk-invitations"
            onEscapeKeyDown={(event) => { if (bulkSending) event.preventDefault(); }}>
            <DialogHeading alert icon={Mail} tone="add" title="Resend invitations?">
              This will send <strong className="lm-strong">{selectedEligibleCount} invitation email{selectedEligibleCount === 1 ? '' : 's'}</strong> to the selected Active agents.
            </DialogHeading>
            <div className="lm-dialog-actions">
              <AlertPrimitive.Cancel asChild>
                <button type="button" className="aw-btn" disabled={bulkSending} data-testid="button-cancel-bulk-invitations">Cancel</button>
              </AlertPrimitive.Cancel>
              <button type="button" className="aw-btn aw-btn--primary" disabled={bulkSending || !selectedEligibleCount}
                onClick={() => void resendSelected()} data-testid="button-confirm-bulk-invitations">
                {bulkSending ? 'Sending…' : 'Send invitations'}
              </button>
            </div>
          </AlertPrimitive.Content>
        </AlertPrimitive.Portal>
      </AlertPrimitive.Root>
    </section>
  );
}
