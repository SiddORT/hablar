import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import * as AlertPrimitive from '@radix-ui/react-alert-dialog';
import {
  getLanguages, createLanguage, updateLanguage, deleteLanguage, setLanguageStatus, getAdminSession,
  type Language, type LanguagePage,
} from '@workspace/api-client-react';
import { ChevronLeft, ChevronRight, Languages, Pencil, Plus, Power, RefreshCw, Search, Trash2, X } from 'lucide-react';

type Filter = 'All' | 'Active' | 'Inactive';
const WRITE = { headers: { 'X-Hablar-Intent': 'admin' }, credentials: 'same-origin' as const };
const READ = { credentials: 'same-origin' as const };

function statusOf(error: unknown): number | undefined {
  const s = (error as { status?: unknown } | null)?.status;
  return typeof s === 'number' ? s : undefined;
}

type Editing = { mode: 'add' } | { mode: 'edit'; lang: Language } | null;

export function LanguageMaster({ onAuthLost }: { onAuthLost: (message: string) => void }) {
  const [filter, setFilter] = useState<Filter>('All');
  const [search, setSearch] = useState('');
  const [draftSearch, setDraftSearch] = useState('');
  const [pageSize, setPageSize] = useState(10);
  const [page, setPage] = useState(1);
  const [tick, setTick] = useState(0);
  const [state, setState] = useState<{ kind: 'loading'; prev?: LanguagePage } | { kind: 'error'; message: string } | { kind: 'ok'; data: LanguagePage }>({ kind: 'loading' });
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [editing, setEditing] = useState<Editing>(null);
  const [name, setName] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmDel, setConfirmDel] = useState<Language | null>(null);
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const pendingIds = useRef(new Set<string>());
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
      setSearch(draftSearch.trim());
      setPage(1);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [draftSearch]);

  useEffect(() => {
    const ctrl = new AbortController();
    setState((s) => ({ kind: 'loading', prev: s.kind === 'ok' ? s.data : s.kind === 'loading' ? s.prev : undefined }));
    getLanguages({ page, pageSize, ...(filter !== 'All' ? { status: filter } : {}), ...(search ? { search } : {}) }, { ...READ, signal: ctrl.signal })
      .then((data) => {
        if (ctrl.signal.aborted) return;
        setState({ kind: 'ok', data });
        if (data.page !== page) setPage(data.page);
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        const s = statusOf(err);
        if (s === 401 || s === 403) { authRef.current('You were signed out. Please sign in again.'); return; }
        setState({ kind: 'error', message: err instanceof TypeError ? 'The connection was interrupted.' : 'We could not load languages.' });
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

  /** Returns a user message, or null if auth was lost and handled. */
  async function explain(err: unknown, fallback: string): Promise<string | null> {
    const s = statusOf(err);
    if (s === 401) { authRef.current('Your session ended. Please sign in again.'); return null; }
    if (s === 403) {
      try { await getAdminSession(READ); } catch (e) {
        if (statusOf(e) === 401 || statusOf(e) === 403) { authRef.current('Your session ended. Please sign in again.'); return null; }
      }
      return 'This change was blocked by write protection. Nothing was saved.';
    }
    if (s === 409) return 'A language with this name already exists.';
    if (s === 404) return 'That language no longer exists. The list has been refreshed.';
    if (s === 400 || s === 422) return 'That name could not be used. Use 1 to 100 characters.';
    if (err instanceof TypeError) return 'The connection was interrupted. Nothing was confirmed as saved.';
    return fallback;
  }

  function focusAfter(el: HTMLElement | null) {
    requestAnimationFrame(() => {
      if (el?.isConnected) el.focus();
      else (addBtn.current ?? headingRef.current)?.focus();
    });
  }

  function openAdd(e: React.MouseEvent<HTMLElement>) {
    returnTo.current = e.currentTarget; setName(''); setFormError(null); setEditing({ mode: 'add' });
  }
  function openEdit(e: React.MouseEvent<HTMLElement>, lang: Language) {
    returnTo.current = e.currentTarget; setName(lang.name); setFormError(null); setEditing({ mode: 'edit', lang });
  }

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy.current || !editing) return;
    const trimmed = name.trim();
    if (!trimmed) { setFormError('Enter a language name.'); return; }
    if (trimmed.length > 100) { setFormError('Use 100 characters or fewer.'); return; }
    busy.current = true; setSaving(true); setFormError(null);
    try {
      if (editing.mode === 'add') await createLanguage({ name: trimmed }, WRITE);
      else await updateLanguage(editing.lang.id, { name: trimmed }, WRITE);
      if (!mounted.current) return;
      setNotice({ kind: 'success', text: editing.mode === 'add' ? `Added ${trimmed} as Active.` : `Renamed to ${trimmed}.` });
      setEditing(null);
      refresh();
    } catch (err) {
      const msg = await explain(err, 'The language could not be saved.');
      if (!mounted.current) return;
      if (msg) setFormError(msg);
      if (statusOf(err) === 404) {
        if (msg) setNotice({ kind: 'error', text: msg });
        returnTo.current = addBtn.current;
        setEditing(null); refresh();
      }
    } finally {
      busy.current = false;
      if (mounted.current) setSaving(false);
    }
  }

  async function doDelete() {
    if (busy.current || !confirmDel) return;
    const lang = confirmDel;
    busy.current = true; setSaving(true);
    try {
      await deleteLanguage(lang.id, WRITE);
      if (!mounted.current) return;
      setNotice({ kind: 'success', text: `Deleted ${lang.name}.` });
      returnTo.current = addBtn.current;
      setConfirmDel(null);
      refresh();
    } catch (err) {
      const msg = await explain(err, 'The language could not be deleted.');
      if (!mounted.current) return;
      setConfirmDel(null);
      if (msg) setNotice({ kind: 'error', text: msg });
      refresh();
    } finally {
      busy.current = false;
      if (mounted.current) setSaving(false);
    }
  }

  async function toggle(lang: Language) {
    if (pendingIds.current.has(lang.id)) return;
    pendingIds.current.add(lang.id);
    setBusyIds((s) => new Set(s).add(lang.id));
    const next = lang.status === 'Active' ? 'Inactive' : 'Active';
    try {
      await setLanguageStatus(lang.id, { status: next }, WRITE);
      if (!mounted.current) return;
      setNotice({ kind: 'success', text: `${lang.name} is now ${next}.` });
      refresh();
    } catch (err) {
      const msg = await explain(err, 'The status could not be changed.');
      if (!mounted.current) return;
      if (msg) setNotice({ kind: 'error', text: msg });
      refresh();
    } finally {
      pendingIds.current.delete(lang.id);
      if (mounted.current) setBusyIds((s) => { const n = new Set(s); n.delete(lang.id); return n; });
    }
  }

  const data = state.kind === 'ok' ? state.data : state.kind === 'loading' ? state.prev : undefined;
  const loading = state.kind === 'loading';
  const showSkeleton = loading && !data;
  const items = data?.items ?? [];
  const curPage = data?.page ?? page;
  const totalPages = Math.max(1, data?.totalPages ?? 1);
  const startRow = (curPage - 1) * (data?.pageSize ?? pageSize);

  return (
    <section className="lm" aria-labelledby="lm-heading">
      <div className="aw-logs-head">
        <div>
          <span className="section-kicker">Masters</span>
          <h1 id="lm-heading" ref={headingRef} tabIndex={-1}>Language Master</h1>
          <p className="aw-muted">Languages listeners can offer. New entries start Active.</p>
        </div>
        <div className="aw-logs-actions">
          <button type="button" className="aw-btn" onClick={refresh} disabled={loading} data-testid="button-refresh-languages">
            <RefreshCw size={16} aria-hidden="true" className={loading ? 'aw-spin' : undefined} /> Refresh
          </button>
          <button ref={addBtn} type="button" className="aw-btn aw-btn--primary" onClick={openAdd} data-testid="button-add-language">
            <Plus size={16} aria-hidden="true" /> Add language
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
        {data && <span className="aw-muted" data-testid="text-language-total">{data.total} language{data.total === 1 ? '' : 's'}</span>}
        <form className="im-search" role="search" aria-label="Search languages" onSubmit={(event) => {
          event.preventDefault();
          const value = draftSearch.trim();
          setDraftSearch(value); setPage(1);
          if (value === search) refresh(); else setSearch(value);
        }}>
          <label htmlFor="lm-search" className="visually-hidden">Search language name</label>
          <span className="im-search-field">
            <Search size={15} aria-hidden="true" />
            <input id="lm-search" ref={searchRef} type="search" className="lm-input" value={draftSearch} maxLength={200}
              placeholder="Search language name" onChange={(event) => setDraftSearch(event.target.value)} data-testid="input-search-languages" />
            {draftSearch && <button type="button" className="im-search-clear" aria-label="Clear language search" data-testid="button-clear-search-languages"
              onClick={() => { setSearch(''); setDraftSearch(''); setPage(1); searchRef.current?.focus(); }}>
              <X size={15} aria-hidden="true" />
            </button>}
          </span>
        </form>
      </div>

      <div aria-live="polite" className="lm-notice-slot">
        {notice && (
          <p className={`form-status ${notice.kind === 'success' ? 'form-status--success' : 'form-status--error'} lm-notice`} role={notice.kind === 'error' ? 'alert' : 'status'} data-testid="text-language-notice">
            <span>{notice.text}</span>
            <button type="button" className="lm-x" onClick={() => setNotice(null)} aria-label="Dismiss message"><X size={15} aria-hidden="true" /></button>
          </p>
        )}
      </div>

      <div aria-busy={loading}>
        {loading && <span className="visually-hidden" role="status">Loading languages</span>}
        {state.kind === 'error' && (
          <div className="aw-state" role="alert">
            <p>{state.message}</p>
            <button type="button" className="aw-btn" onClick={refresh} data-testid="button-retry-languages">Try again</button>
          </div>
        )}
        {state.kind === 'ok' && items.length === 0 && (
          <div className="aw-state" data-testid="text-languages-empty">
            <Languages size={28} aria-hidden="true" />
            <p>{search ? 'No languages match your search.' : filter === 'All' ? 'No languages yet. Add the first one.' : `No ${filter.toLowerCase()} languages.`}</p>
          </div>
        )}
        {(showSkeleton || items.length > 0) && (
          <div className={`aw-table-wrap${loading ? ' lm-stale' : ''}`} role="region" aria-label="Languages table" tabIndex={0}>
            <table className="aw-table lm-table">
              <thead>
                <tr>
                  <th scope="col" className="lm-sr">Sr. No.</th>
                  <th scope="col">Language Name</th>
                  <th scope="col">Status</th>
                  <th scope="col" className="lm-act-h">Action</th>
                </tr>
              </thead>
              <tbody>
                {showSkeleton
                  ? [0, 1, 2, 3, 4].map((i) => <tr key={i} className="aw-skel-row" aria-hidden="true">{[0, 1, 2, 3].map((j) => <td key={j}><i /></td>)}</tr>)
                  : items.map((lang, i) => {
                    const rowBusy = busyIds.has(lang.id);
                    return (
                      <tr key={lang.id} data-testid={`row-language-${lang.id}`}>
                        <td className="lm-sr">{startRow + i + 1}</td>
                        <td className="lm-name" data-testid={`text-language-name-${lang.id}`}>{lang.name}</td>
                        <td><span className={`aw-pill ${lang.status === 'Active' ? 'aw-pill--live' : ''}`} data-testid={`status-language-${lang.id}`}>{lang.status}</span></td>
                        <td>
                          <div className="lm-actions">
                            <button type="button" className="aw-btn aw-btn--sm aw-act aw-act--edit" disabled={rowBusy || loading} onClick={(e) => openEdit(e, lang)} aria-label={`Edit ${lang.name}`} data-testid={`button-edit-language-${lang.id}`}>
                              <Pencil size={14} aria-hidden="true" /> <span className="lm-lbl">Edit</span>
                            </button>
                            <button type="button" className={`aw-btn aw-btn--sm aw-act ${lang.status === 'Active' ? 'aw-act--off' : 'aw-act--on'}`} disabled={rowBusy || loading} onClick={() => void toggle(lang)}
                              aria-label={`${lang.status === 'Active' ? 'Deactivate' : 'Activate'} ${lang.name}`} data-testid={`button-toggle-language-${lang.id}`}>
                              <Power size={14} aria-hidden="true" className={rowBusy ? 'aw-spin' : undefined} />
                              <span className="lm-lbl">{rowBusy ? 'Saving…' : lang.status === 'Active' ? 'Deactivate' : 'Activate'}</span>
                            </button>
                            <button type="button" className="aw-btn aw-btn--sm lm-danger aw-act aw-act--delete" disabled={rowBusy || loading} onClick={(e) => { returnTo.current = e.currentTarget; setConfirmDel(lang); }}
                              aria-label={`Delete ${lang.name}`} data-testid={`button-delete-language-${lang.id}`}>
                              <Trash2 size={14} aria-hidden="true" /> <span className="lm-lbl">Delete</span>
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

      <nav className="aw-pager" aria-label="Language pages">
        <label className="aw-page-size">
          Rows per page
          <select value={pageSize} data-testid="select-languages-page-size" onChange={(e) => { setPageSize(Number(e.target.value)); setPage(1); }}>
            {[10, 20, 50, 100].map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </label>
        <div className="aw-page-controls">
          <button type="button" className="aw-btn" disabled={curPage <= 1 || loading} onClick={() => setPage(curPage - 1)} data-testid="button-prev-languages">
            <ChevronLeft size={16} aria-hidden="true" /> Previous
          </button>
          <span className="aw-muted aw-page-summary" data-testid="text-languages-page" aria-live="polite">
            {data ? `Page ${curPage} of ${totalPages}` : loading ? 'Loading…' : 'Page unavailable'}
            {data && <small>{items.length ? `Rows ${startRow + 1}–${startRow + items.length} of ${data.total}` : `0 of ${data.total}`}</small>}
          </span>
          <button type="button" className="aw-btn" disabled={curPage >= totalPages || loading} onClick={() => setPage(curPage + 1)} data-testid="button-next-languages">
            Next <ChevronRight size={16} aria-hidden="true" />
          </button>
        </div>
      </nav>

      <DialogPrimitive.Root open={!!editing} onOpenChange={(o) => { if (!o && !busy.current) setEditing(null); }}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="lm-overlay" />
          <DialogPrimitive.Content className="lm-dialog" data-testid="dialog-language"
            onCloseAutoFocus={(e) => { e.preventDefault(); focusAfter(returnTo.current); }}
            onEscapeKeyDown={(e) => { if (busy.current) e.preventDefault(); }}
            onPointerDownOutside={(e) => { if (busy.current) e.preventDefault(); }}>
            <DialogPrimitive.Title className="lm-dialog-title">{editing?.mode === 'edit' ? 'Edit language' : 'Add language'}</DialogPrimitive.Title>
            <DialogPrimitive.Description className="aw-muted">
              {editing?.mode === 'edit' ? 'Update the display name. Status is unchanged.' : 'New languages are added as Active.'}
            </DialogPrimitive.Description>
            <form onSubmit={submit} noValidate className="lm-form">
              <label htmlFor="lm-name" className="lm-label">Language name</label>
              <input id="lm-name" className="lm-input" value={name} maxLength={100} autoComplete="off"
                onChange={(e) => { setName(e.target.value); if (formError) setFormError(null); }}
                aria-invalid={!!formError} aria-describedby={formError ? 'lm-name-err lm-name-hint' : 'lm-name-hint'} data-testid="input-language-name" />
              <div className="lm-hint" id="lm-name-hint"><span>Unique, case-insensitive.</span><span>{name.trim().length}/100</span></div>
              {formError && <p id="lm-name-err" className="form-status form-status--error" role="alert" data-testid="text-language-form-error">{formError}</p>}
              <div className="lm-dialog-actions">
                <DialogPrimitive.Close asChild>
                  <button type="button" className="aw-btn" disabled={saving} data-testid="button-cancel-language">Cancel</button>
                </DialogPrimitive.Close>
                <button type="submit" className="aw-btn aw-btn--primary" disabled={saving} data-testid="button-save-language">
                  {saving ? 'Saving…' : editing?.mode === 'edit' ? 'Save changes' : 'Add language'}
                </button>
              </div>
            </form>
            <DialogPrimitive.Close className="lm-close" aria-label="Close" disabled={saving}><X size={18} aria-hidden="true" /></DialogPrimitive.Close>
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>

      <AlertPrimitive.Root open={!!confirmDel} onOpenChange={(o) => { if (!o && !busy.current) setConfirmDel(null); }}>
        <AlertPrimitive.Portal>
          <AlertPrimitive.Overlay className="lm-overlay" />
          <AlertPrimitive.Content className="lm-dialog lm-dialog--sm" data-testid="dialog-delete-language"
            onCloseAutoFocus={(e) => { e.preventDefault(); focusAfter(returnTo.current); }}
            onEscapeKeyDown={(e) => { if (busy.current) e.preventDefault(); }}>
            <AlertPrimitive.Title className="lm-dialog-title">Delete language?</AlertPrimitive.Title>
            <AlertPrimitive.Description className="aw-muted">
              <strong className="lm-strong">{confirmDel?.name}</strong> will be permanently removed. This cannot be undone.
            </AlertPrimitive.Description>
            <div className="lm-dialog-actions">
              <AlertPrimitive.Cancel asChild>
                <button type="button" className="aw-btn" disabled={saving} data-testid="button-cancel-delete">Cancel</button>
              </AlertPrimitive.Cancel>
              <button type="button" className="aw-btn lm-btn-danger" disabled={saving} onClick={() => void doDelete()} data-testid="button-confirm-delete">
                {saving ? 'Deleting…' : 'Delete'}
              </button>
            </div>
          </AlertPrimitive.Content>
        </AlertPrimitive.Portal>
      </AlertPrimitive.Root>
    </section>
  );
}
