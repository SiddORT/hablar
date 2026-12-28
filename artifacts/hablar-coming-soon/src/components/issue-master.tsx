import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import {
  getIssues, createIssue, updateIssue, setIssueStatus, getAdminSession,
  type Issue, type IssuePage,
} from '@workspace/api-client-react';
import { ClipboardList, Pencil, Plus, Power, RefreshCw, Search, X } from 'lucide-react';
import { TablePager } from '@/components/table-pager';
import { AuditCell } from '@/components/audit-cell';
import { DialogHeading, StatusDialog, useReturnFocus } from '@/components/admin-dialogs';
import { notify } from '@/hooks/use-toast';
import { Rainbow } from '@/components/rainbow-text';

type Filter = 'All' | 'Active' | 'Inactive';
const WRITE = { headers: { 'X-Hablar-Intent': 'admin' }, credentials: 'same-origin' as const };
const READ = { credentials: 'same-origin' as const };

function statusOf(error: unknown): number | undefined {
  const s = (error as { status?: unknown } | null)?.status;
  return typeof s === 'number' ? s : undefined;
}

type Editing = { mode: 'add' } | { mode: 'edit'; issue: Issue } | null;

type Props = { onAuthLost: (message: string) => void; when: (value: string) => string };

export function IssueMaster({ onAuthLost, when }: Props) {
  const [filter, setFilter] = useState<Filter>('All');
  const [pageSize, setPageSize] = useState(10);
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [draft, setDraft] = useState('');
  const [tick, setTick] = useState(0);
  const [state, setState] = useState<{ kind: 'loading'; prev?: IssuePage } | { kind: 'error'; message: string } | { kind: 'ok'; data: IssuePage }>({ kind: 'loading' });
  const [editing, setEditing] = useState<Editing>(null);
  const [name, setName] = useState('');
  const [desc, setDesc] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirming, setConfirming] = useState<Issue | null>(null);
  const busy = useRef(false);
  const mounted = useRef(true);
  const authRef = useRef(onAuthLost);
  authRef.current = onAuthLost;
  const returnTo = useRef<HTMLElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const addBtn = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setSearch(draft.trim());
      setPage(1);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [draft]);

  useEffect(() => {
    const ctrl = new AbortController();
    setState((s) => ({ kind: 'loading', prev: s.kind === 'ok' ? s.data : s.kind === 'loading' ? s.prev : undefined }));
    getIssues({ page, pageSize, ...(filter !== 'All' ? { status: filter } : {}), ...(search ? { search } : {}) }, { ...READ, signal: ctrl.signal })
      .then((data) => {
        if (ctrl.signal.aborted) return;
        setState({ kind: 'ok', data });
        if (data.page !== page) setPage(data.page);
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        const s = statusOf(err);
        if (s === 401 || s === 403) { authRef.current('You were signed out. Please sign in again.'); return; }
        setState({ kind: 'error', message: err instanceof TypeError ? 'The connection was interrupted.' : s === 400 ? 'That search could not be used.' : 'We could not load issues.' });
      });
    return () => ctrl.abort();
  }, [page, pageSize, filter, search, tick]);

  const refresh = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    const onVis = () => { if (document.visibilityState === 'visible' && !busy.current) refresh(); };
    window.addEventListener('focus', onVis);
    document.addEventListener('visibilitychange', onVis);
    return () => { window.removeEventListener('focus', onVis); document.removeEventListener('visibilitychange', onVis); };
  }, [refresh]);

  async function explain(err: unknown, fallback: string): Promise<string | null> {
    const s = statusOf(err);
    if (s === 401) { authRef.current('Your session ended. Please sign in again.'); return null; }
    if (s === 403) {
      try { await getAdminSession(READ); } catch (e) {
        if (statusOf(e) === 401 || statusOf(e) === 403) { authRef.current('Your session ended. Please sign in again.'); return null; }
      }
      return 'This change was blocked by write protection. Nothing was saved.';
    }
    if (s === 409) return 'An issue with this name already exists.';
    if (s === 404) return 'That issue no longer exists. The list has been refreshed.';
    if (s === 400 || s === 422) return 'Use a name of 1 to 100 characters and an optional description of up to 2000 characters.';
    if (err instanceof TypeError) return 'The connection was interrupted. Nothing was confirmed as saved.';
    return fallback;
  }

  function openAdd(e: React.MouseEvent<HTMLElement>) {
    returnTo.current = e.currentTarget; setName(''); setDesc(''); setFormError(null); setEditing({ mode: 'add' });
  }
  function openEdit(e: React.MouseEvent<HTMLElement>, issue: Issue) {
    returnTo.current = e.currentTarget; setName(issue.name); setDesc(issue.description); setFormError(null); setEditing({ mode: 'edit', issue });
  }

  function applySearch(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const q = draft.trim().slice(0, 200);
    setDraft(q); setPage(1);
    if (q === search) refresh(); else setSearch(q);
  }
  function clearSearch() {
    setDraft(''); setPage(1); setSearch('');
    searchRef.current?.focus();
  }

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy.current || !editing) return;
    const n = name.trim();
    const d = desc.trim();
    if (!n) { setFormError('Enter an issue name.'); return; }
    if (n.length > 100) { setFormError('Use 100 characters or fewer for the name.'); return; }
    if (d.length > 2000) { setFormError('Use 2000 characters or fewer for the description.'); return; }
    busy.current = true; setSaving(true); setFormError(null);
    try {
      if (editing.mode === 'add') await createIssue({ name: n, description: d }, WRITE);
      else await updateIssue(editing.issue.id, { name: n, description: d }, WRITE);
      if (!mounted.current) return;
      notify('success', editing.mode === 'add' ? `Added ${n} as Active.` : `Saved ${n}.`);
      setEditing(null);
      refresh();
    } catch (err) {
      const msg = await explain(err, 'The issue could not be saved.');
      if (!mounted.current) return;
      const status = statusOf(err);
      // Problems with what was typed stay beside the field; other failures are toasts.
      if (msg) {
        if (status === 409 || status === 400 || status === 422) setFormError(msg);
        else notify('error', msg);
      }
      if (status === 404) {
        returnTo.current = addBtn.current;
        setEditing(null); refresh();
      }
    } finally {
      busy.current = false;
      if (mounted.current) setSaving(false);
    }
  }

  function askStatus(e: React.MouseEvent<HTMLElement>, issue: Issue) {
    returnTo.current = e.currentTarget; setConfirming(issue);
  }

  async function changeStatus() {
    if (busy.current || !confirming) return;
    const issue = confirming;
    const next = issue.status === 'Active' ? 'Inactive' : 'Active';
    busy.current = true; setSaving(true);
    try {
      await setIssueStatus(issue.id, { status: next }, WRITE);
      if (!mounted.current) return;
      notify('success', `${issue.name} is now ${next}.`);
    } catch (err) {
      // A refused deactivation says why; other conflicts here are not about the name.
      const detail = (err as { data?: { detail?: unknown } } | null)?.data?.detail;
      const msg = statusOf(err) === 409 && typeof detail === 'string' ? detail
        : await explain(err, 'The status could not be changed.');
      if (!mounted.current) return;
      if (msg) notify('error', msg);
    } finally {
      busy.current = false;
      if (mounted.current) setSaving(false);
    }
    setConfirming(null);
    refresh();
  }

  const data = state.kind === 'ok' ? state.data : state.kind === 'loading' ? state.prev : undefined;
  const loading = state.kind === 'loading';
  const focusAfter = useReturnFocus(loading, addBtn, headingRef);
  const showSkeleton = loading && !data;
  const items = data?.items ?? [];
  const curPage = data?.page ?? page;
  const totalPages = Math.max(1, data?.totalPages ?? 1);
  const startRow = (curPage - 1) * (data?.pageSize ?? pageSize);

  const emptyText = search
    ? `No ${filter === 'All' ? '' : `${filter.toLowerCase()} `}issues match "${search}".`
    : filter === 'All' ? 'No issues yet. Add the first one.' : `No ${filter.toLowerCase()} issues.`;

  return (
    <section className="lm im" aria-labelledby="im-heading">
      <div className="aw-logs-head">
        <div>
          <span className="section-kicker">Masters</span>
          <h1 id="im-heading" ref={headingRef} tabIndex={-1}><Rainbow>Issue Master</Rainbow></h1>
          <p className="aw-muted">Issues people can bring to a listener. New entries start Active.</p>
        </div>
        <div className="aw-logs-actions">
          <button type="button" className="aw-btn" onClick={refresh} disabled={loading} data-testid="button-refresh-issues">
            <RefreshCw size={16} aria-hidden="true" className={loading ? 'aw-spin' : undefined} /> Refresh
          </button>
          <button ref={addBtn} type="button" className="aw-btn aw-btn--primary" onClick={openAdd} data-testid="button-add-issue">
            <Plus size={16} aria-hidden="true" /> Add issue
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
              onClick={() => { setFilter(f); setPage(1); }} data-testid={`filter-issues-${f.toLowerCase()}`}>{f}</button>
          ))}
        </div>
        {data && <span className="aw-muted" data-testid="text-issue-total">{data.total} issue{data.total === 1 ? '' : 's'}{search ? ' found' : ''}</span>}
        <form className="im-search" role="search" onSubmit={applySearch} aria-label="Search issues">
          <label htmlFor="im-search" className="visually-hidden">Search name or description</label>
          <span className="im-search-field">
            <Search size={15} aria-hidden="true" />
            <input id="im-search" ref={searchRef} type="search" className="lm-input" placeholder="Search name or description"
              value={draft} maxLength={200} onChange={(e) => setDraft(e.target.value)} data-testid="input-search-issues" />
            {draft && <button type="button" className="im-search-clear" onClick={clearSearch} aria-label="Clear issue search" data-testid="button-clear-search-issues">
              <X size={15} aria-hidden="true" />
            </button>}
          </span>
        </form>
      </div>

      <div aria-busy={loading}>
        {loading && <span className="visually-hidden" role="status">Loading issues</span>}
        {state.kind === 'error' && (
          <div className="aw-state" role="alert">
            <p>{state.message}</p>
            <button type="button" className="aw-btn" onClick={refresh} data-testid="button-retry-issues">Try again</button>
          </div>
        )}
        {state.kind === 'ok' && items.length === 0 && (
          <div className="aw-state" data-testid="text-issues-empty">
            <ClipboardList size={28} aria-hidden="true" />
            <p className="im-empty">{emptyText}</p>
            {search && <button type="button" className="aw-btn" onClick={clearSearch}>Clear search</button>}
          </div>
        )}
        {(showSkeleton || items.length > 0) && (
          <div className={`aw-table-wrap${loading ? ' lm-stale' : ''}`} role="region" aria-label="Issues table" tabIndex={0}>
            <table className="aw-table lm-table mt-table im-table">
              <colgroup>
                <col className="mt-sr" />
                <col className="im-col-name" />
                <col className="im-col-desc" />
                <col className="mt-audit" />
                <col className="mt-audit" />
                <col className="mt-status" />
                <col className="mt-action" />
              </colgroup>
              <thead>
                <tr>
                  <th scope="col" className="lm-sr">Sr. No.</th>
                  <th scope="col">Issue Name</th>
                  <th scope="col">Description</th>
                  <th scope="col" className="aw-audit-h">Created details</th>
                  <th scope="col" className="aw-audit-h">Updated details</th>
                  <th scope="col">Status</th>
                  <th scope="col" className="lm-act-h">Action</th>
                </tr>
              </thead>
              <tbody>
                {showSkeleton
                  ? [0, 1, 2, 3, 4].map((i) => <tr key={i} className="aw-skel-row" aria-hidden="true">{[0, 1, 2, 3, 4, 5, 6].map((j) => <td key={j}><i /></td>)}</tr>)
                  : items.map((issue, i) => {
                    return (
                      <tr key={issue.id} data-testid={`row-issue-${issue.id}`}>
                        <td className="lm-sr">{startRow + i + 1}</td>
                        <td className="lm-name im-name" data-testid={`text-issue-name-${issue.id}`}>{issue.name}</td>
                        <td className="im-desc" data-testid={`text-issue-description-${issue.id}`}>{issue.description || '—'}</td>
                        <AuditCell by={issue.createdBy} at={issue.createdAt} when={when} />
                        <AuditCell by={issue.updatedBy} at={issue.updatedAt} when={when} />
                        <td><span className={`aw-pill ${issue.status === 'Active' ? 'aw-pill--live' : ''}`} data-testid={`status-issue-${issue.id}`}>{issue.status}</span></td>
                        <td>
                          <div className="lm-actions">
                            <button type="button" className="aw-btn aw-btn--sm aw-act aw-act--edit" disabled={loading} onClick={(e) => openEdit(e, issue)} aria-label={`Edit ${issue.name}`} data-testid={`button-edit-issue-${issue.id}`}>
                              <Pencil size={14} aria-hidden="true" /> <span className="lm-lbl">Edit</span>
                            </button>
                            <button type="button" className={`aw-btn aw-btn--sm aw-act ${issue.status === 'Active' ? 'aw-act--off' : 'aw-act--on'}`} disabled={loading} onClick={(e) => askStatus(e, issue)}
                              aria-label={`${issue.status === 'Active' ? 'Deactivate' : 'Activate'} ${issue.name}`} data-testid={`button-toggle-issue-${issue.id}`}>
                              <Power size={14} aria-hidden="true" />
                              <span className="lm-lbl">{issue.status === 'Active' ? 'Deactivate' : 'Activate'}</span>
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <TablePager id="issues" label="Issue pages" page={curPage} pageSize={pageSize}
        onPageSize={(size) => { setPageSize(size); setPage(1); }}
        onPrevious={() => setPage(curPage - 1)} onNext={() => setPage(curPage + 1)}
        previousDisabled={curPage <= 1 || loading} nextDisabled={curPage >= totalPages || loading} />

      <DialogPrimitive.Root open={!!editing} onOpenChange={(o) => { if (!o && !busy.current) setEditing(null); }}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="lm-overlay" />
          <DialogPrimitive.Content className="lm-dialog im-dialog" data-testid="dialog-issue"
            onCloseAutoFocus={(e) => { e.preventDefault(); focusAfter(returnTo.current); }}
            onEscapeKeyDown={(e) => { if (busy.current) e.preventDefault(); }}
            onPointerDownOutside={(e) => { if (busy.current) e.preventDefault(); }}>
            <DialogHeading icon={editing?.mode === 'edit' ? Pencil : Plus} tone={editing?.mode === 'edit' ? 'edit' : 'add'}
              title={editing?.mode === 'edit' ? 'Edit issue' : 'Add issue'}>
              {editing?.mode === 'edit' ? 'Update the name and description. Status is unchanged.' : 'New issues are added as Active.'}
            </DialogHeading>
            <form onSubmit={submit} noValidate className="lm-form">
              <label htmlFor="im-name" className="lm-label">Issue name</label>
              <input id="im-name" className="lm-input" value={name} maxLength={100} autoComplete="off"
                onChange={(e) => { setName(e.target.value); if (formError) setFormError(null); }}
                aria-invalid={!!formError && (!name.trim() || name.trim().length > 100)}
                aria-describedby={formError ? 'im-form-err im-name-hint' : 'im-name-hint'} data-testid="input-issue-name" />
              <div className="lm-hint" id="im-name-hint"><span>Unique, case-insensitive.</span><span>{name.trim().length}/100</span></div>
              <label htmlFor="im-desc" className="lm-label im-gap">Description (optional)</label>
              <textarea id="im-desc" className="lm-input im-textarea" value={desc} maxLength={2000} rows={5}
                onChange={(e) => { setDesc(e.target.value); if (formError) setFormError(null); }}
                aria-invalid={!!formError && desc.trim().length > 2000}
                aria-describedby={formError ? 'im-form-err im-desc-hint' : 'im-desc-hint'} data-testid="input-issue-description" />
              <div className="lm-hint" id="im-desc-hint"><span>Optional.</span><span>{desc.trim().length}/2000</span></div>
              {formError && <p id="im-form-err" className="form-status form-status--error" role="alert" data-testid="text-issue-form-error">{formError}</p>}
              <div className="lm-dialog-actions">
                <DialogPrimitive.Close asChild>
                  <button type="button" className="aw-btn" disabled={saving} data-testid="button-cancel-issue">Cancel</button>
                </DialogPrimitive.Close>
                <button type="submit" className="aw-btn aw-btn--primary" disabled={saving} data-testid="button-save-issue">
                  {saving ? 'Saving…' : editing?.mode === 'edit' ? 'Save changes' : 'Add issue'}
                </button>
              </div>
            </form>
            <DialogPrimitive.Close className="lm-close" aria-label="Close" disabled={saving}><X size={18} aria-hidden="true" /></DialogPrimitive.Close>
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>

      <StatusDialog record={confirming} noun="issue" saving={saving} onCancel={() => setConfirming(null)}
        onConfirm={() => void changeStatus()} onCloseFocus={() => focusAfter(returnTo.current)} />
    </section>
  );
}
