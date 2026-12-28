import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import {
  getCoinPlans, createCoinPlan, updateCoinPlan, setCoinPlanStatus, getAdminSession,
  type CoinPlan, type CoinPlanInput, type CoinPlanPage,
} from '@workspace/api-client-react';
import { IndianRupee, Pencil, Plus, Power, RefreshCw, Search, X } from 'lucide-react';
import { TablePager } from '@/components/table-pager';
import { AuditCell } from '@/components/audit-cell';
import { DialogHeading, StatusDialog, useReturnFocus } from '@/components/admin-dialogs';
import { PlanHistoryDrawer } from '@/components/plan-history-drawer';
import { notify } from '@/hooks/use-toast';
import { Rainbow } from '@/components/rainbow-text';

type Filter = 'All' | 'Active' | 'Inactive';
const WRITE = { headers: { 'X-Hablar-Intent': 'admin' }, credentials: 'same-origin' as const };
const READ = { credentials: 'same-origin' as const };

type NumberKey = Exclude<keyof CoinPlanInput, 'name'>;
const NUMBERS: { key: NumberKey; label: string; min: number; max: number }[] = [
  { key: 'priceRupees', label: 'Price in rupees (₹)', min: 1, max: 1_000_000 },
  { key: 'coins', label: 'Coins', min: 1, max: 1_000_000 },
  { key: 'bonusCoins', label: 'Bonus coins', min: 0, max: 1_000_000 },
  { key: 'validityDays', label: 'Validity in days', min: 1, max: 3650 },
  { key: 'displayOrder', label: 'Display order', min: 0, max: 10_000 },
];
type Draft = Record<keyof CoinPlanInput, string>;
const BLANK: Draft = { name: '', priceRupees: '', coins: '', bonusCoins: '0', validityDays: '', displayOrder: '' };
const count = (value: number) => value.toLocaleString('en-IN');

function statusOf(error: unknown): number | undefined {
  const s = (error as { status?: unknown } | null)?.status;
  return typeof s === 'number' ? s : undefined;
}

type Editing = { mode: 'add' } | { mode: 'edit'; plan: CoinPlan } | null;

type Props = { onAuthLost: (message: string) => void; when: (value: string) => string };

export function PlanMaster({ onAuthLost, when }: Props) {
  const [filter, setFilter] = useState<Filter>('All');
  const [pageSize, setPageSize] = useState(10);
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [draft, setDraft] = useState('');
  const [tick, setTick] = useState(0);
  const [state, setState] = useState<{ kind: 'loading'; prev?: CoinPlanPage } | { kind: 'error'; message: string } | { kind: 'ok'; data: CoinPlanPage }>({ kind: 'loading' });
  const [editing, setEditing] = useState<Editing>(null);
  const [form, setForm] = useState<Draft>(BLANK);
  const [invalid, setInvalid] = useState<keyof CoinPlanInput | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirming, setConfirming] = useState<CoinPlan | null>(null);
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
    getCoinPlans({ page, pageSize, ...(filter !== 'All' ? { status: filter } : {}), ...(search ? { search } : {}) }, { ...READ, signal: ctrl.signal })
      .then((data) => {
        if (ctrl.signal.aborted) return;
        setState({ kind: 'ok', data });
        if (data.page !== page) setPage(data.page);
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        const s = statusOf(err);
        if (s === 401 || s === 403) { authRef.current('You were signed out. Please sign in again.'); return; }
        setState({ kind: 'error', message: err instanceof TypeError ? 'The connection was interrupted.' : s === 400 ? 'That search could not be used.' : 'We could not load plans.' });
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
    if (s === 409) return 'A plan with this name already exists.';
    if (s === 404) return 'That plan no longer exists. The list has been refreshed.';
    if (s === 400 || s === 422) return 'Check the plan: whole numbers only, within the limits shown.';
    if (err instanceof TypeError) return 'The connection was interrupted. Nothing was confirmed as saved.';
    return fallback;
  }

  function open(e: React.MouseEvent<HTMLElement>, next: Exclude<Editing, null>) {
    returnTo.current = e.currentTarget;
    setForm(next.mode === 'add' ? BLANK : {
      name: next.plan.name, ...Object.fromEntries(NUMBERS.map(({ key }) => [key, String(next.plan[key])])),
    } as Draft);
    setFormError(null); setInvalid(null); setEditing(next);
  }
  function change(key: keyof CoinPlanInput, value: string) {
    setForm((f) => ({ ...f, [key]: value }));
    setFormError(null); setInvalid(null);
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
    const n = form.name.trim();
    const refuse = (key: keyof CoinPlanInput, message: string) => { setInvalid(key); setFormError(message); };
    if (!n) { refuse('name', 'Enter a plan name.'); return; }
    for (const { key, label, min, max } of NUMBERS) {
      const text = form[key].trim();
      if (!/^\d+$/.test(text) || Number(text) < min || Number(text) > max) {
        refuse(key, `${label}: enter a whole number from ${count(min)} to ${count(max)}.`);
        return;
      }
    }
    const input = { name: n, ...Object.fromEntries(NUMBERS.map(({ key }) => [key, Number(form[key])])) } as CoinPlanInput;
    busy.current = true; setSaving(true); setFormError(null); setInvalid(null);
    try {
      if (editing.mode === 'add') await createCoinPlan(input, WRITE);
      else await updateCoinPlan(editing.plan.id, input, WRITE);
      if (!mounted.current) return;
      notify('success', editing.mode === 'add' ? `Added ${n} as Active.` : `Saved ${n}.`);
      setEditing(null);
      refresh();
    } catch (err) {
      const msg = await explain(err, 'The plan could not be saved.');
      if (!mounted.current) return;
      const status = statusOf(err);
      // Problems with what was typed stay beside the field; other failures are toasts.
      if (msg) {
        if (status === 409) refuse('name', msg);
        else if (status === 400 || status === 422) setFormError(msg);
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

  function askStatus(e: React.MouseEvent<HTMLElement>, plan: CoinPlan) {
    returnTo.current = e.currentTarget; setConfirming(plan);
  }

  async function changeStatus() {
    if (busy.current || !confirming) return;
    const plan = confirming;
    const next = plan.status === 'Active' ? 'Inactive' : 'Active';
    busy.current = true; setSaving(true);
    try {
      await setCoinPlanStatus(plan.id, { status: next }, WRITE);
      if (!mounted.current) return;
      notify('success', `${plan.name} is now ${next}.`);
    } catch (err) {
      const msg = await explain(err, 'The status could not be changed.');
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
    ? `No ${filter === 'All' ? '' : `${filter.toLowerCase()} `}plans match "${search}".`
    : filter === 'All' ? 'No plans yet. Add the first one.' : `No ${filter.toLowerCase()} plans.`;

  return (
    <section className="lm cp" aria-labelledby="cp-heading">
      <div className="aw-logs-head">
        <div>
          <h1 id="cp-heading" ref={headingRef} tabIndex={-1}><Rainbow>Coin Plan Master</Rainbow></h1>
          <p className="aw-muted">Prepaid coin packs. Callers cannot buy them yet. Plans are deactivated, never deleted.</p>
        </div>
        <div className="aw-logs-actions">
          <button type="button" className="aw-btn" onClick={refresh} disabled={loading} data-testid="button-refresh-plans">
            <RefreshCw size={16} aria-hidden="true" className={loading ? 'aw-spin' : undefined} /> Refresh
          </button>
          <button ref={addBtn} type="button" className="aw-btn aw-btn--primary" onClick={(e) => open(e, { mode: 'add' })} data-testid="button-add-plan">
            <Plus size={16} aria-hidden="true" /> Add plan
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
              onClick={() => { setFilter(f); setPage(1); }} data-testid={`filter-plans-${f.toLowerCase()}`}>{f}</button>
          ))}
        </div>
        {data && <span className="aw-muted" data-testid="text-plan-total">{data.total} plan{data.total === 1 ? '' : 's'}{search ? ' found' : ''}</span>}
        <form className="im-search" role="search" onSubmit={applySearch} aria-label="Search plans">
          <label htmlFor="cp-search" className="visually-hidden">Search plan name</label>
          <span className="im-search-field">
            <Search size={15} aria-hidden="true" />
            <input id="cp-search" ref={searchRef} type="search" className="lm-input" placeholder="Search plan name"
              value={draft} maxLength={200} onChange={(e) => setDraft(e.target.value)} data-testid="input-search-plans" />
            {draft && <button type="button" className="im-search-clear" onClick={clearSearch} aria-label="Clear plan search" data-testid="button-clear-search-plans">
              <X size={15} aria-hidden="true" />
            </button>}
          </span>
        </form>
      </div>

      <div aria-busy={loading}>
        {loading && <span className="visually-hidden" role="status">Loading plans</span>}
        {state.kind === 'error' && (
          <div className="aw-state" role="alert">
            <p>{state.message}</p>
            <button type="button" className="aw-btn" onClick={refresh} data-testid="button-retry-plans">Try again</button>
          </div>
        )}
        {state.kind === 'ok' && items.length === 0 && (
          <div className="aw-state" data-testid="text-plans-empty">
            <IndianRupee size={28} aria-hidden="true" />
            <p className="im-empty">{emptyText}</p>
            {search && <button type="button" className="aw-btn" onClick={clearSearch}>Clear search</button>}
          </div>
        )}
        {(showSkeleton || items.length > 0) && (
          <div className={`aw-table-wrap${loading ? ' lm-stale' : ''}`} role="region" aria-label="Coin plans table" tabIndex={0}>
            <table className="aw-table lm-table mt-table cp-table">
              <colgroup>
                <col className="mt-sr" />
                <col className="cp-col-order" />
                <col />
                <col className="cp-col-number" />
                <col className="cp-col-number" />
                <col className="cp-col-number" />
                <col className="cp-col-number" />
                <col className="mt-audit" />
                <col className="mt-audit" />
                <col className="mt-status" />
                <col className="cp-col-action" />
              </colgroup>
              <thead>
                <tr>
                  <th scope="col" className="lm-sr">Sr. No.</th>
                  <th scope="col">Display order</th>
                  <th scope="col">Plan name</th>
                  <th scope="col">Price</th>
                  <th scope="col">Coins</th>
                  <th scope="col">Bonus coins</th>
                  <th scope="col">Validity</th>
                  <th scope="col" className="aw-audit-h">Created details</th>
                  <th scope="col" className="aw-audit-h">Updated details</th>
                  <th scope="col">Status</th>
                  <th scope="col" className="lm-act-h">Action</th>
                </tr>
              </thead>
              <tbody>
                {showSkeleton
                  ? [0, 1, 2, 3, 4].map((i) => <tr key={i} className="aw-skel-row" aria-hidden="true">{Array.from({ length: 11 }, (_, j) => <td key={j}><i /></td>)}</tr>)
                  : items.map((plan, i) => (
                    <tr key={plan.id} data-testid={`row-plan-${plan.id}`}>
                      <td className="lm-sr">{startRow + i + 1}</td>
                      <td>{count(plan.displayOrder)}</td>
                      <td className="lm-name">{plan.name}</td>
                      <td>₹{count(plan.priceRupees)}</td>
                      <td>{count(plan.coins)}</td>
                      <td>{count(plan.bonusCoins)}</td>
                      <td>{count(plan.validityDays)} {plan.validityDays === 1 ? 'day' : 'days'}</td>
                      <AuditCell by={plan.createdBy} at={plan.createdAt} when={when} />
                      <AuditCell by={plan.updatedBy} at={plan.updatedAt} when={when} />
                      <td><span className={`aw-pill ${plan.status === 'Active' ? 'aw-pill--live' : ''}`} data-testid={`status-plan-${plan.id}`}>{plan.status}</span></td>
                      <td>
                        <div className="lm-actions cp-actions">
                          <button type="button" className="aw-btn aw-btn--sm aw-act aw-act--edit" disabled={loading} onClick={(e) => open(e, { mode: 'edit', plan })} aria-label={`Edit ${plan.name}`} data-testid={`button-edit-plan-${plan.id}`}>
                            <Pencil size={14} aria-hidden="true" /> <span className="lm-lbl">Edit</span>
                          </button>
                          <PlanHistoryDrawer plan={plan} onAuthLost={onAuthLost} when={when} />
                          <button type="button" className={`aw-btn aw-btn--sm aw-act ${plan.status === 'Active' ? 'aw-act--off' : 'aw-act--on'}`} disabled={loading} onClick={(e) => askStatus(e, plan)}
                            aria-label={`${plan.status === 'Active' ? 'Deactivate' : 'Activate'} ${plan.name}`} data-testid={`button-toggle-plan-${plan.id}`}>
                            <Power size={14} aria-hidden="true" />
                            <span className="lm-lbl">{plan.status === 'Active' ? 'Deactivate' : 'Activate'}</span>
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <TablePager id="plans" label="Plan pages" page={curPage} pageSize={pageSize}
        onPageSize={(size) => { setPageSize(size); setPage(1); }}
        onPrevious={() => setPage(curPage - 1)} onNext={() => setPage(curPage + 1)}
        previousDisabled={curPage <= 1 || loading} nextDisabled={curPage >= totalPages || loading} />

      <DialogPrimitive.Root open={!!editing} onOpenChange={(o) => { if (!o && !busy.current) setEditing(null); }}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="lm-overlay" />
          <DialogPrimitive.Content className="lm-dialog im-dialog" data-testid="dialog-plan"
            onCloseAutoFocus={(e) => { e.preventDefault(); focusAfter(returnTo.current); }}
            onEscapeKeyDown={(e) => { if (busy.current) e.preventDefault(); }}
            onPointerDownOutside={(e) => { if (busy.current) e.preventDefault(); }}>
            <DialogHeading icon={editing?.mode === 'edit' ? Pencil : Plus} tone={editing?.mode === 'edit' ? 'edit' : 'add'}
              title={editing?.mode === 'edit' ? 'Edit plan' : 'Add plan'}>
              {editing?.mode === 'edit' ? 'Coins already granted keep their expiry. Status is unchanged.' : 'New plans are added as Active.'}
            </DialogHeading>
            <form onSubmit={submit} noValidate className="lm-form">
              <div className="cp-form">
                <div className="cp-field cp-field--wide">
                  <label htmlFor="cp-name" className="lm-label">Plan name</label>
                  <input id="cp-name" className="lm-input" value={form.name} maxLength={100} autoComplete="off"
                    onChange={(e) => change('name', e.target.value)} aria-invalid={invalid === 'name'}
                    aria-describedby={invalid === 'name' ? 'cp-form-err' : undefined} data-testid="input-plan-name" />
                </div>
                {NUMBERS.map(({ key, label }) => (
                  <div className="cp-field" key={key}>
                    <label htmlFor={`cp-${key}`} className="lm-label">{label}</label>
                    <input id={`cp-${key}`} className="lm-input" inputMode="numeric" autoComplete="off" value={form[key]}
                      onChange={(e) => change(key, e.target.value)} aria-invalid={invalid === key}
                      aria-describedby={invalid === key ? 'cp-form-err' : undefined} data-testid={`input-plan-${key}`} />
                  </div>
                ))}
              </div>
              {formError && <p id="cp-form-err" className="form-status form-status--error" role="alert" data-testid="text-plan-form-error">{formError}</p>}
              <div className="lm-dialog-actions">
                <DialogPrimitive.Close asChild>
                  <button type="button" className="aw-btn" disabled={saving} data-testid="button-cancel-plan">Cancel</button>
                </DialogPrimitive.Close>
                <button type="submit" className="aw-btn aw-btn--primary" disabled={saving} data-testid="button-save-plan">
                  {saving ? 'Saving…' : editing?.mode === 'edit' ? 'Save changes' : 'Add plan'}
                </button>
              </div>
            </form>
            <DialogPrimitive.Close className="lm-close" aria-label="Close" disabled={saving}><X size={18} aria-hidden="true" /></DialogPrimitive.Close>
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>

      <StatusDialog record={confirming} noun="plan" saving={saving} onCancel={() => setConfirming(null)}
        onConfirm={() => void changeStatus()} onCloseFocus={() => focusAfter(returnTo.current)} />
    </section>
  );
}
