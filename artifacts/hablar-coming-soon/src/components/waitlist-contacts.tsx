import { useEffect, useRef, useState } from 'react';
import { countWaitlistExportContacts, getExportWaitlistContactsUrl, viewWaitlistContacts, type WaitlistContactPage } from '@workspace/api-client-react';
import { Contact, RefreshCw } from 'lucide-react';
import { DateRangeFilter, FilterToggle, useListExport } from '@/components/list-export';
import { TablePager } from '@/components/table-pager';
import { Rainbow } from '@/components/rainbow-text';

type State = { kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'ok'; data: WaitlistContactPage };

type Request = { page: number; pageSize: number; startDate?: string; endDate?: string };

type Props = {
  onAuthLost: (message: string) => void;
  when: (value: string | null | undefined) => string;
};

/** Contacts stay in component state only: no query cache, gone on leaving the page. */
export function WaitlistContacts({ onAuthLost, when }: Props) {
  const [request, setRequest] = useState<Request>({ page: 1, pageSize: 10 });
  const [state, setState] = useState<State>({ kind: 'loading' });
  const headingRef = useRef<HTMLHeadingElement>(null);
  const authRef = useRef(onAuthLost);
  authRef.current = onAuthLost;

  // Each request is one audited viewing, so it runs only when the page, size or dates are asked for.
  useEffect(() => {
    const ctrl = new AbortController();
    setState({ kind: 'loading' });
    viewWaitlistContacts(request, { headers: { 'X-Hablar-Intent': 'admin' }, credentials: 'same-origin', signal: ctrl.signal })
      .then((data) => { if (!ctrl.signal.aborted) setState({ kind: 'ok', data }); })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        const status = (err as { status?: unknown } | null)?.status;
        if (status === 401 || status === 403) {
          authRef.current('You were signed out. Please sign in again.');
          return;
        }
        setState({ kind: 'error', message: status === 422 ? 'Those dates could not be used. Please check the range.' : err instanceof TypeError ? 'The connection was interrupted.' : 'We could not load waitlist contacts.' });
      });
    return () => ctrl.abort();
  }, [request]);

  // The applied range lives in the request.
  const [filtersOpen, setFiltersOpen] = useState(false);
  const filtered = !!(request.startDate || request.endDate);
  const exporter = useListExport({
    id: 'waitlist', title: 'Export waitlist', description: 'Choose which contacts to export and the file type.',
    legend: 'Contacts', noun: 'contact', url: getExportWaitlistContactsUrl(),
    range: { startDate: request.startDate, endDate: request.endDate },
    count: countWaitlistExportContacts, onAuthLost, headingRef,
  });

  const loading = state.kind === 'loading';
  const data = state.kind === 'ok' ? state.data : null;
  const page = data?.page ?? request.page;
  const refresh = () => setRequest((r) => ({ ...r }));

  function go(next: number) {
    setRequest((r) => ({ ...r, page: next }));
    headingRef.current?.focus();
  }

  return (
    <section className="aw-logs" aria-labelledby="aw-waitlist-heading">
      <div className="aw-logs-head">
        <div>
          <span className="section-kicker">Private contact data</span>
          <h1 id="aw-waitlist-heading" ref={headingRef} tabIndex={-1}><Rainbow>Waitlist</Rainbow></h1>
          <p className="aw-muted">Newest signups first. Each viewing and export is recorded in Activity Logs.</p>
        </div>
        <div className="aw-logs-actions">
          {data && <span className="aw-muted" data-testid="text-waitlist-total">{data.total} contact{data.total === 1 ? '' : 's'}</span>}
          <FilterToggle open={filtersOpen} filtered={filtered} onToggle={() => setFiltersOpen((open) => !open)}
            controls="aw-waitlist-filters" testId="button-toggle-waitlist-filters" />
          <button type="button" className="aw-btn" onClick={refresh} disabled={loading} data-testid="button-refresh-waitlist">
            <RefreshCw size={16} aria-hidden="true" className={loading ? 'aw-spin' : undefined} /> Refresh
          </button>
          {exporter.button}
        </div>
      </div>

      <DateRangeFilter id="aw-waitlist-filters" noun="signup" open={filtersOpen} filtered={filtered} disabled={loading}
        onApply={(range) => setRequest(({ pageSize }) => ({ page: 1, pageSize, ...range }))}
        onClear={() => setRequest(({ pageSize }) => ({ page: 1, pageSize }))} />

      {exporter.error}

      <div aria-live="polite" aria-busy={loading}>
        {loading && <span className="visually-hidden" role="status">Loading waitlist contacts</span>}
        {state.kind === 'error' && (
          <div className="aw-state" role="alert">
            <p>{state.message}</p>
            <button type="button" className="aw-btn" onClick={refresh} data-testid="button-retry-waitlist">Try again</button>
          </div>
        )}
        {data && data.items.length === 0 && (
          <div className="aw-state" data-testid="text-waitlist-empty">
            <Contact size={28} aria-hidden="true" />
            <p>{filtered ? 'No signups match these dates.' : 'No one has joined the waitlist yet.'}</p>
          </div>
        )}
        {(loading || (data && data.items.length > 0)) && (
          <div className="aw-table-wrap" role="region" aria-label="Waitlist contacts table" tabIndex={0}>
            <table className="aw-table aw-contacts">
              <thead>
                <tr>
                  <th scope="col">Sr. No.</th>
                  <th scope="col">Email</th>
                  <th scope="col">Phone</th>
                  <th scope="col">Signed up</th>
                </tr>
              </thead>
              <tbody>
                {data
                  ? data.items.map((contact, index) => (
                    <tr key={contact.id} data-testid={`row-contact-${contact.id}`}>
                      <td>{(data.page - 1) * data.pageSize + index + 1}</td>
                      <td>{contact.email ?? '—'}</td>
                      <td>{contact.phone ?? '—'}</td>
                      <td>{when(contact.signedUpAt)}</td>
                    </tr>
                  ))
                  : [0, 1, 2, 3].map((i) => <tr key={i} className="aw-skel-row" aria-hidden="true">{[0, 1, 2, 3].map((j) => <td key={j}><i /></td>)}</tr>)}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <TablePager id="waitlist" label="Waitlist pages" page={page} pageSize={request.pageSize} disabled={loading}
        onPageSize={(pageSize) => setRequest((r) => ({ ...r, page: 1, pageSize }))}
        onPrevious={() => go(page - 1)}
        onNext={() => go(page + 1)}
        previousDisabled={!data || page <= 1} nextDisabled={!data || page >= data.totalPages} />

      {exporter.dialog}
    </section>
  );
}
