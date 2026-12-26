import { useCallback, useEffect, useRef, useState } from 'react';
import { getListeners, type ListenerPage } from '@workspace/api-client-react';
import { Ear, RefreshCw, Search, X } from 'lucide-react';
import { formatMobile } from '@/components/agent-form';
import { TablePager } from '@/components/table-pager';
import { Rainbow } from '@/components/rainbow-text';
import { WalletCreditsDrawer } from '@/components/wallet-credits-drawer';

type Props = {
  onAuthLost: (message: string) => void;
  when: (value: string) => string;
  day: (value: string) => string;
};

export function ListenerList({ onAuthLost, when, day }: Props) {
  const [search, setSearch] = useState('');
  const [draftSearch, setDraftSearch] = useState('');
  const [pageSize, setPageSize] = useState(10);
  const [page, setPage] = useState(1);
  const [tick, setTick] = useState(0);
  const [data, setData] = useState<ListenerPage>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const authRef = useRef(onAuthLost);
  authRef.current = onAuthLost;
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const term = draftSearch.trim();
    if (term === search) return;
    const timer = window.setTimeout(() => { setSearch(term); setPage(1); }, 300);
    return () => window.clearTimeout(timer);
  }, [draftSearch, search]);

  useEffect(() => {
    const ctrl = new AbortController();
    setLoading(true); setError('');
    getListeners({ page, pageSize, ...(search ? { search } : {}) }, { credentials: 'same-origin', signal: ctrl.signal })
      .then((next) => {
        if (ctrl.signal.aborted) return;
        setData(next); setLoading(false);
        if (next.page !== page) setPage(next.page);
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        const status = (err as { status?: number }).status;
        setData(undefined); setLoading(false);
        if (status === 401 || status === 403) { authRef.current('You were signed out. Please sign in again.'); return; }
        setError(err instanceof TypeError ? 'The connection was interrupted.' : 'We could not load callers.');
      });
    return () => ctrl.abort();
  }, [page, pageSize, search, tick]);

  const refresh = useCallback(() => setTick((t) => t + 1), []);

  const items = data?.items ?? [];
  const curPage = data?.page ?? page;
  const totalPages = Math.max(1, data?.totalPages ?? 1);
  const startRow = (curPage - 1) * (data?.pageSize ?? pageSize);

  return (
    <section className="lm" aria-labelledby="li-heading">
      <div className="aw-logs-head">
        <div>
          <span className="section-kicker">Registrations</span>
          <h1 id="li-heading" tabIndex={-1}><Rainbow>Callers</Rainbow></h1>
          <p className="aw-muted">People who registered and verified their email, newest first.</p>
        </div>
        <div className="aw-logs-actions">
          <button type="button" className="aw-btn" onClick={refresh} disabled={loading} data-testid="button-refresh-listeners">
            <RefreshCw size={16} aria-hidden="true" className={loading ? 'aw-spin' : undefined} /> Refresh
          </button>
        </div>
      </div>

      <div className="lm-toolbar">
        {data && <span className="aw-muted" data-testid="text-listener-total">{data.total} caller{data.total === 1 ? '' : 's'}</span>}
        <form className="im-search" role="search" aria-label="Search callers" onSubmit={(event) => {
          event.preventDefault();
          const value = draftSearch.trim();
          setDraftSearch(value); setPage(1);
          if (value === search) refresh(); else setSearch(value);
        }}>
          <label htmlFor="li-search" className="visually-hidden">Search callers</label>
          <span className="im-search-field">
            <Search size={15} aria-hidden="true" />
            <input id="li-search" ref={searchRef} type="search" className="lm-input" value={draftSearch} maxLength={200}
              placeholder="Search name, email, phone or language" onChange={(event) => setDraftSearch(event.target.value)} data-testid="input-search-listeners" />
            {draftSearch && <button type="button" className="im-search-clear" aria-label="Clear caller search" data-testid="button-clear-search-listeners"
              onClick={() => { setSearch(''); setDraftSearch(''); setPage(1); searchRef.current?.focus(); }}>
              <X size={15} aria-hidden="true" />
            </button>}
          </span>
        </form>
      </div>

      <div aria-busy={loading}>
        {loading && <span className="visually-hidden" role="status">Loading callers</span>}
        {error && (
          <div className="aw-state" role="alert">
            <p>{error}</p>
            <button type="button" className="aw-btn" onClick={refresh} data-testid="button-retry-listeners">Try again</button>
          </div>
        )}
        {!loading && data && items.length === 0 && (
          <div className="aw-state" data-testid="text-listeners-empty">
            <Ear size={28} aria-hidden="true" />
            <p>{search ? 'No callers match your search.' : 'No callers yet.'}</p>
          </div>
        )}
        {((loading && !data) || items.length > 0) && (
          <div className={`aw-table-wrap${loading ? ' lm-stale' : ''}`} role="region" aria-label="Callers table" tabIndex={0}>
            <table className="aw-table lm-table mt-table cl-table">
              <colgroup>
                <col className="mt-sr" />
                <col className="cl-col-name" />
                <col className="cl-col-phone" />
                <col className="cl-col-email" />
                <col className="cl-col-gender" />
                <col className="cl-col-birth" />
                <col className="cl-col-age" />
                <col className="cl-col-language" />
                <col className="mt-audit" />
              </colgroup>
              <thead>
                <tr>
                  <th scope="col">Sr. No.</th>
                  <th scope="col">Full name</th>
                  <th scope="col">Phone</th>
                  <th scope="col">Email</th>
                  <th scope="col">Gender</th>
                  <th scope="col">Date of birth</th>
                  <th scope="col">Age</th>
                  <th scope="col">Language</th>
                  <th scope="col">Wallet balance</th>
                  <th scope="col">Wallet history</th>
                  <th scope="col">Registered</th>
                </tr>
              </thead>
              <tbody>
                {!data
                  ? [0, 1, 2, 3, 4].map((i) => <tr key={i} className="aw-skel-row" aria-hidden="true">{Array.from({ length: 10 }, (_, j) => <td key={j}><i /></td>)}</tr>)
                  : items.map((item, i) => (
                    <tr key={item.id} data-testid={`row-listener-${item.id}`}>
                      <td className="lm-sr">{startRow + i + 1}</td>
                      <td className="lm-name">{item.firstName} {item.lastName}</td>
                      <td>{item.mobile && item.mobileCountry ? formatMobile(item.mobile, item.mobileCountry) : '—'}</td>
                      <td>{item.email}</td>
                      <td>{item.gender}</td>
                      <td>{day(item.dateOfBirth)}</td>
                      <td>{item.age}</td>
                      <td>{item.language}</td>
                      <td data-testid={`text-wallet-balance-${item.id}`}>{item.walletBalance.toLocaleString('en-US')}</td>
                      <td><WalletCreditsDrawer callerId={item.id} callerName={`${item.firstName} ${item.lastName}`}
                        onAuthLost={onAuthLost} when={when} /></td>
                      <td>{when(item.createdAt)}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <TablePager id="listeners" label="Caller pages" page={curPage} pageSize={pageSize}
        onPageSize={(size) => { setPageSize(size); setPage(1); }}
        onPrevious={() => setPage(curPage - 1)} onNext={() => setPage(curPage + 1)}
        previousDisabled={curPage <= 1 || loading} nextDisabled={curPage >= totalPages || loading} />
    </section>
  );
}
