import { useEffect, useRef, useState } from 'react';
import { countWaitlistExportContacts, getExportWaitlistContactsUrl, viewWaitlistContacts, type WaitlistContactPage, type WaitlistExportInput } from '@workspace/api-client-react';
import { ChevronDown, Contact, Download, RefreshCw } from 'lucide-react';
import { TablePager } from '@/components/table-pager';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';

type State = { kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'ok'; data: WaitlistContactPage };

type Format = WaitlistExportInput['format'];
const FORMATS: { format: Format; name: string }[] = [{ format: 'csv', name: 'CSV' }, { format: 'xlsx', name: 'Excel' }];
type ExportCountState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'ok'; count: number }
  | { kind: 'error' };

type Props = {
  onAuthLost: (message: string) => void;
  when: (value: string | null | undefined) => string;
};

/** Contacts stay in component state only: no query cache, gone on leaving the page. */
export function WaitlistContacts({ onAuthLost, when }: Props) {
  const [request, setRequest] = useState({ page: 1, pageSize: 10 });
  const [state, setState] = useState<State>({ kind: 'loading' });
  const headingRef = useRef<HTMLHeadingElement>(null);
  const authRef = useRef(onAuthLost);
  authRef.current = onAuthLost;

  // Each request is one audited viewing, so it runs only when the page or size is asked for.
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
        setState({ kind: 'error', message: err instanceof TypeError ? 'The connection was interrupted.' : 'We could not load waitlist contacts.' });
      });
    return () => ctrl.abort();
  }, [request]);

  const [exporting, setExporting] = useState<Format | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  // A ref, so a second click is refused even before the buttons re-render as disabled.
  const exportRef = useRef<AbortController | null>(null);
  useEffect(() => () => exportRef.current?.abort(), []);

  // Signup dates limit exports only; the table always lists every contact.
  const [range, setRange] = useState({ startDate: '', endDate: '' });
  const [rangeError, setRangeError] = useState<string | null>(null);
  const [exportCount, setExportCount] = useState<ExportCountState>({ kind: 'idle' });
  const startRef = useRef<HTMLInputElement>(null);
  const endRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!range.startDate && !range.endDate) {
      setExportCount({ kind: 'idle' });
      return;
    }
    if ([startRef, endRef].some((ref) => ref.current?.validity.badInput)
      || (range.startDate && range.endDate && range.startDate > range.endDate)) {
      setExportCount({ kind: 'idle' });
      return;
    }

    const ctrl = new AbortController();
    setExportCount({ kind: 'loading' });
    const timeout = window.setTimeout(() => {
      countWaitlistExportContacts({
        startDate: range.startDate || undefined,
        endDate: range.endDate || undefined,
      }, {
        headers: { 'X-Hablar-Intent': 'admin' },
        credentials: 'same-origin',
        cache: 'no-store',
        signal: ctrl.signal,
      }).then(({ count }) => {
        if (!ctrl.signal.aborted) setExportCount({ kind: 'ok', count });
      }).catch((err) => {
        if (ctrl.signal.aborted) return;
        const status = (err as { status?: unknown } | null)?.status;
        if (status === 401 || status === 403) {
          authRef.current('You were signed out. Please sign in again.');
          return;
        }
        setExportCount({ kind: 'error' });
      });
    }, 200);

    return () => {
      window.clearTimeout(timeout);
      ctrl.abort();
    };
  }, [range.startDate, range.endDate]);

  function changeRange(next: Partial<typeof range>) {
    setRange((r) => ({ ...r, ...next }));
    setRangeError(null);
  }

  function clearRange() {
    // Also wipe half-typed dates, which state holds as '' already.
    for (const ref of [startRef, endRef]) if (ref.current) ref.current.value = '';
    changeRange({ startDate: '', endDate: '' });
  }

  // Fetched directly, not through the generated function, to read the server's dated filename.
  async function exportFile(format: Format) {
    if (exportRef.current) return;
    // A half-typed date reads as blank, which would silently export everyone.
    const invalid = [startRef, endRef].some((ref) => ref.current?.validity.badInput)
      ? 'Enter complete, valid dates or clear them.'
      : range.startDate && range.endDate && range.startDate > range.endDate
        ? 'Start date must be on or before end date.'
        : null;
    setRangeError(invalid);
    setExportError(null);
    if (invalid) return;
    const ctrl = new AbortController();
    exportRef.current = ctrl;
    setExporting(format);
    try {
      const response = await fetch(getExportWaitlistContactsUrl(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Hablar-Intent': 'admin' },
        credentials: 'same-origin',
        cache: 'no-store',
        // Blank dates are left out, so no range means every contact.
        body: JSON.stringify({ format, startDate: range.startDate || undefined, endDate: range.endDate || undefined }),
        signal: ctrl.signal,
      });
      if (response.status === 401 || response.status === 403) {
        authRef.current('You were signed out. Please sign in again.');
        return;
      }
      if (!response.ok) throw new Error('Export failed');
      const file = await response.blob();
      if (ctrl.signal.aborted) return;
      const url = URL.createObjectURL(file);
      const link = document.createElement('a');
      link.href = url;
      link.download = /filename="([^"]+)"/.exec(response.headers.get('Content-Disposition') ?? '')?.[1] ?? `hablar-waitlist.${format}`;
      document.body.append(link);
      link.click();
      link.remove();
      // Some browsers read the file after the click returns.
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      if (ctrl.signal.aborted) return;
      const name = format === 'csv' ? 'CSV' : 'Excel';
      setExportError(err instanceof TypeError ? `The connection was interrupted. The ${name} file was not downloaded.` : `We could not export the ${name} file. Please try again.`);
    } finally {
      if (exportRef.current === ctrl) {
        exportRef.current = null;
        setExporting(null);
      }
    }
  }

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
          <h1 id="aw-waitlist-heading" ref={headingRef} tabIndex={-1}>Waitlist</h1>
          <p className="aw-muted">Newest signups first. Each viewing and export is recorded in Activity Logs.</p>
        </div>
        <div className="aw-logs-actions">
          {data && <span className="aw-muted" data-testid="text-waitlist-total">{data.total} contact{data.total === 1 ? '' : 's'}</span>}
          <button type="button" className="aw-btn" onClick={refresh} disabled={loading} data-testid="button-refresh-waitlist">
            <RefreshCw size={16} aria-hidden="true" className={loading ? 'aw-spin' : undefined} /> Refresh
          </button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button" className="aw-btn" disabled={exporting !== null}
                aria-busy={exporting !== null} data-testid="button-export-waitlist">
                {exporting
                  ? <RefreshCw size={16} aria-hidden="true" className="aw-spin" />
                  : <Download size={16} aria-hidden="true" />}
                {exporting ? `Exporting ${FORMATS.find(({ format }) => format === exporting)?.name}…` : 'Export'}
                {!exporting && <ChevronDown size={14} aria-hidden="true" />}
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" collisionPadding={8} className="aw-export-menu">
              {FORMATS.map(({ format, name }) => (
                <DropdownMenuItem key={format} className="aw-export-menu-item"
                  onSelect={() => void exportFile(format)} data-testid={`item-export-${format}`}>
                  <Download size={16} aria-hidden="true" />
                  {name}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      <div className="aw-filters" role="group" aria-label="Signup dates to export">
        <div className="aw-filter-field">
          <label htmlFor="aw-export-start">Export signups from</label>
          <input id="aw-export-start" ref={startRef} type="date" value={range.startDate} max={range.endDate || undefined}
            onChange={(e) => changeRange({ startDate: e.target.value })} aria-invalid={!!rangeError}
            aria-describedby={`${rangeError ? 'aw-export-range-error' : 'aw-export-range-hint'} aw-export-count`} data-testid="input-export-start-date" />
        </div>
        <div className="aw-filter-field">
          <label htmlFor="aw-export-end">To (inclusive)</label>
          <input id="aw-export-end" ref={endRef} type="date" value={range.endDate} min={range.startDate || undefined}
            onChange={(e) => changeRange({ endDate: e.target.value })} aria-invalid={!!rangeError}
            aria-describedby={`${rangeError ? 'aw-export-range-error' : 'aw-export-range-hint'} aw-export-count`} data-testid="input-export-end-date" />
        </div>
        <div className="aw-filter-actions">
          <button type="button" className="aw-btn" onClick={clearRange} data-testid="button-clear-export-dates">Clear dates</button>
        </div>
        <p id="aw-export-range-hint" className="aw-muted aw-filter-error">Leave both blank to export every contact. Dates do not filter the table below.</p>
        <p id="aw-export-count" className="aw-muted aw-filter-error" role="status" aria-live="polite" data-testid="text-export-count">
          {exportCount.kind === 'loading' && 'Checking how many contacts match these dates…'}
          {exportCount.kind === 'ok' && `This export will include ${exportCount.count} contact${exportCount.count === 1 ? '' : 's'}.`}
          {exportCount.kind === 'error' && 'Could not check the matching count. You can still export the selected dates.'}
          {exportCount.kind === 'idle' && (range.startDate || range.endDate)
            ? range.startDate && range.endDate && range.startDate > range.endDate
              ? 'Start date must be on or before end date.'
              : 'Choose a complete date to preview the export count.'
            : exportCount.kind === 'idle'
              ? 'Choose dates to preview how many contacts the export will include.'
              : null}
        </p>
        {rangeError && <p id="aw-export-range-error" className="form-status form-status--error aw-filter-error" role="alert">{rangeError}</p>}
      </div>

      {exportError && <p className="form-status form-status--error" role="alert" data-testid="text-export-error">{exportError}</p>}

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
            <p>No one has joined the waitlist yet.</p>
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
        onPageSize={(pageSize) => setRequest({ page: 1, pageSize })}
        onPrevious={() => go(page - 1)}
        onNext={() => go(page + 1)}
        previousDisabled={!data || page <= 1} nextDisabled={!data || page >= data.totalPages} />
    </section>
  );
}
