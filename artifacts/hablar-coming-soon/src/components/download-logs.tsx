import { useEffect, useRef, useState } from 'react';
import { countDownloadLogExport, getExportDownloadLogsUrl, viewDownloadLogs, type DownloadLog, type DownloadLogPage } from '@workspace/api-client-react';
import { Download, RefreshCw, Search, X } from 'lucide-react';
import { DateRangeFilter, FilterToggle, useListExport } from '@/components/list-export';
import { TablePager } from '@/components/table-pager';
import { Rainbow } from '@/components/rainbow-text';

type State = { kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'ok'; data: DownloadLogPage };
type Request = { page: number; pageSize: number; startDate?: string; endDate?: string; search?: string };
type Props = {
  onAuthLost: (message: string) => void;
  when: (value: string | null | undefined) => string;
};

const COLUMNS: { title: string; value: (log: DownloadLog, when: Props['when']) => string | number | null }[] = [
  { title: 'Downloaded at', value: (log, when) => when(log.downloadedAt) },
  { title: 'Downloaded by', value: (log) => log.downloadedBy },
  { title: 'File name', value: (log) => log.fileName },
  { title: 'File type', value: (log) => log.fileType },
  { title: 'Page', value: (log) => log.source },
  { title: 'Records', value: (log) => log.recordCount },
  { title: 'Scope', value: (log) => log.scope },
  { title: 'IP address', value: (log) => log.ipAddress },
  { title: 'Device', value: (log) => log.device },
];

export function DownloadLogs({ onAuthLost, when }: Props) {
  const [request, setRequest] = useState<Request>({ page: 1, pageSize: 10 });
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [draftSearch, setDraftSearch] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const authRef = useRef(onAuthLost);
  authRef.current = onAuthLost;

  useEffect(() => {
    const ctrl = new AbortController();
    setState({ kind: 'loading' });
    viewDownloadLogs(request, { headers: { 'X-Hablar-Intent': 'admin' }, credentials: 'same-origin', cache: 'no-store', signal: ctrl.signal })
      .then((data) => { if (!ctrl.signal.aborted) setState({ kind: 'ok', data }); })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        const status = (err as { status?: unknown } | null)?.status;
        if (status === 401 || status === 403) {
          authRef.current('You were signed out. Please sign in again.');
          return;
        }
        setState({ kind: 'error', message: status === 422 ? 'Those filters could not be used. Please check the dates and search text.' : err instanceof TypeError ? 'The connection was interrupted.' : 'We could not load download logs.' });
      });
    return () => ctrl.abort();
  }, [request]);

  useEffect(() => {
    const search = draftSearch.trim();
    if (search === (request.search ?? '')) return;
    const timer = window.setTimeout(() => {
      setRequest((current) => ({ ...current, page: 1, search: search || undefined }));
    }, 300);
    return () => window.clearTimeout(timer);
  }, [draftSearch, request.search]);

  const [filtersOpen, setFiltersOpen] = useState(false);
  const filtered = !!(request.startDate || request.endDate || request.search);
  const refresh = () => setRequest((r) => ({ ...r }));
  const exporter = useListExport({
    id: 'download-logs', title: 'Export download logs', description: 'Choose which entries to export and the file type.',
    legend: 'Entries', noun: 'record', url: getExportDownloadLogsUrl(),
    range: { startDate: request.startDate, endDate: request.endDate },
    search: request.search, count: countDownloadLogExport, countWithSearch: countDownloadLogExport,
    onAuthLost, headingRef,
    // The export is a download too, so show it.
    onExported: refresh,
  });

  const loading = state.kind === 'loading';
  const data = state.kind === 'ok' ? state.data : null;
  const page = data?.page ?? request.page;

  function go(next: number) {
    setRequest((r) => ({ ...r, page: next }));
    headingRef.current?.focus();
  }

  return (
    <section className="aw-logs" aria-labelledby="aw-downloads-heading">
      <div className="aw-logs-head">
        <div>
          <span className="section-kicker">File history</span>
          <h1 id="aw-downloads-heading" ref={headingRef} tabIndex={-1}><Rainbow>Download Logs</Rainbow></h1>
          <p className="aw-muted">Every file downloaded from the portal, newest first.</p>
        </div>
        <div className="aw-logs-actions">
          {data && <span className="aw-muted" data-testid="text-download-logs-total">{data.total} record{data.total === 1 ? '' : 's'}</span>}
          <FilterToggle open={filtersOpen} filtered={filtered} onToggle={() => setFiltersOpen((open) => !open)}
            controls="aw-download-filters" testId="button-toggle-download-filters" />
          <button type="button" className="aw-btn" onClick={refresh} disabled={loading} data-testid="button-refresh-download-logs">
            <RefreshCw size={16} aria-hidden="true" className={loading ? 'aw-spin' : undefined} /> Refresh
          </button>
          {exporter.button}
        </div>
      </div>

      <DateRangeFilter id="aw-download-filters" noun="download" open={filtersOpen} filtered={filtered} disabled={loading}
        onApply={(range) => setRequest((current) => ({ ...current, page: 1, ...range }))}
        onClear={() => setRequest((current) => ({ ...current, page: 1, startDate: undefined, endDate: undefined }))} />

      <div className="lm-toolbar">
        <div className="im-search" role="search" aria-label="Search download logs">
          <label htmlFor="aw-download-search" className="visually-hidden">Search person, file name, page or file type</label>
          <span className="im-search-field">
            <Search size={15} aria-hidden="true" />
            <input id="aw-download-search" ref={searchRef} type="search" className="lm-input"
              placeholder="Search person, file name, page or type" value={draftSearch} maxLength={200}
              onChange={(event) => setDraftSearch(event.target.value)} data-testid="input-search-download-logs" />
            {draftSearch && <button type="button" className="im-search-clear" aria-label="Clear download log search"
              data-testid="button-clear-search-download-logs"
              onClick={() => { setDraftSearch(''); setRequest((current) => ({ ...current, page: 1, search: undefined })); searchRef.current?.focus(); }}>
              <X size={15} aria-hidden="true" />
            </button>}
          </span>
        </div>
      </div>

      {exporter.error}

      <div aria-live="polite" aria-busy={loading}>
        {loading && <span className="visually-hidden" role="status">Loading download logs</span>}
        {state.kind === 'error' && (
          <div className="aw-state" role="alert">
            <p>{state.message}</p>
            <button type="button" className="aw-btn" onClick={refresh} data-testid="button-retry-download-logs">Try again</button>
          </div>
        )}
        {data && data.items.length === 0 && (
          <div className="aw-state" data-testid="text-download-logs-empty">
            <Download size={28} aria-hidden="true" />
            <p>{filtered ? 'No downloads match these filters.' : 'No files have been downloaded yet.'}</p>
          </div>
        )}
        {(loading || (data && data.items.length > 0)) && (
          <div className="aw-table-wrap" role="region" aria-label="Download logs table" tabIndex={0}>
            <table className="aw-table aw-contacts aw-downloads">
              <thead>
                <tr>
                  <th scope="col">Sr. No.</th>
                  {COLUMNS.map((column) => <th key={column.title} scope="col">{column.title}</th>)}
                </tr>
              </thead>
              <tbody>
                {data
                  ? data.items.map((log, index) => (
                    <tr key={log.id} data-testid={`row-download-${log.id}`}>
                      <td>{(data.page - 1) * data.pageSize + index + 1}</td>
                      {COLUMNS.map((column) => (
                        <td key={column.title}>{column.value(log, when) ?? <span className="aw-muted">Not recorded</span>}</td>
                      ))}
                    </tr>
                  ))
                  : [0, 1, 2, 3].map((i) => <tr key={i} className="aw-skel-row" aria-hidden="true">{Array.from({ length: COLUMNS.length + 1 }, (_, j) => <td key={j}><i /></td>)}</tr>)}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <TablePager id="download-logs" label="Download log pages" page={page} pageSize={request.pageSize} disabled={loading}
        onPageSize={(pageSize) => setRequest((r) => ({ ...r, page: 1, pageSize }))}
        onPrevious={() => go(page - 1)}
        onNext={() => go(page + 1)}
        previousDisabled={!data || page <= 1} nextDisabled={!data || page >= data.totalPages} />

      {exporter.dialog}
    </section>
  );
}
