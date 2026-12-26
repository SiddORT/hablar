import { useEffect, useRef, useState, type FormEvent } from 'react';
import { countWaitlistExportContacts, getExportWaitlistContactsUrl, viewWaitlistContacts, type WaitlistContactPage, type WaitlistExportInput } from '@workspace/api-client-react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { Contact, Download, Filter, RefreshCw, X } from 'lucide-react';
import { DialogHeading, useReturnFocus } from '@/components/admin-dialogs';
import { TablePager } from '@/components/table-pager';

type State = { kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'ok'; data: WaitlistContactPage };

type Format = WaitlistExportInput['format'];
type Scope = 'filtered' | 'all';
type Range = { startDate: string; endDate: string };
type Request = { page: number; pageSize: number; startDate?: string; endDate?: string };
type ExportCountState = { kind: 'loading' } | { kind: 'ok'; count: number } | { kind: 'error' };
const NO_DATES: Range = { startDate: '', endDate: '' };
const FORMATS: { format: Format; name: string }[] = [{ format: 'csv', name: 'CSV' }, { format: 'xlsx', name: 'Excel' }];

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

  const [exporting, setExporting] = useState<Format | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  // A ref, so a second click is refused even before the buttons re-render as disabled.
  const exportRef = useRef<AbortController | null>(null);
  useEffect(() => () => exportRef.current?.abort(), []);

  // What is typed stays a draft until Apply; the applied range lives in the request.
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [draft, setDraft] = useState(NO_DATES);
  const [rangeError, setRangeError] = useState<string | null>(null);
  const startRef = useRef<HTMLInputElement>(null);
  const endRef = useRef<HTMLInputElement>(null);
  const filtered = !!(request.startDate || request.endDate);

  function changeDraft(next: Partial<Range>) {
    setDraft((d) => ({ ...d, ...next }));
    setRangeError(null);
  }

  function applyRange(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const { startDate, endDate } = draft;
    // A half-typed date reads as blank, which would silently match everyone.
    const invalid = [startRef, endRef].some((ref) => ref.current?.validity.badInput)
      || [startDate, endDate].some((value) => value && !/^\d{4}-\d\d-\d\d$/.test(value))
      ? 'Enter complete, valid dates or clear them.'
      : startDate && endDate && startDate > endDate
        ? 'Start date must be on or before end date.'
        : null;
    setRangeError(invalid);
    if (invalid) return;
    setRequest(({ pageSize }) => ({ page: 1, pageSize, startDate: startDate || undefined, endDate: endDate || undefined }));
  }

  function clearRange() {
    // Also wipe half-typed dates, which state holds as '' already.
    for (const ref of [startRef, endRef]) if (ref.current) ref.current.value = '';
    changeDraft(NO_DATES);
    if (filtered) setRequest(({ pageSize }) => ({ page: 1, pageSize }));
  }

  const [choosing, setChoosing] = useState(false);
  const [scope, setScope] = useState<Scope>('all');
  const [format, setFormat] = useState<Format>('csv');
  const exportButton = useRef<HTMLButtonElement>(null);
  // The button is disabled while a file is prepared, so focus returns to it afterwards.
  const focusAfter = useReturnFocus(exporting !== null, exportButton, headingRef);

  // How many contacts the chosen scope holds, shown before anything is downloaded.
  const [exportCount, setExportCount] = useState<ExportCountState>({ kind: 'loading' });
  useEffect(() => {
    if (!choosing) return;
    const ctrl = new AbortController();
    setExportCount({ kind: 'loading' });
    const dates = scope === 'filtered' ? { startDate: request.startDate, endDate: request.endDate } : {};
    countWaitlistExportContacts(dates, {
      headers: { 'X-Hablar-Intent': 'admin' }, credentials: 'same-origin', cache: 'no-store', signal: ctrl.signal,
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
    return () => ctrl.abort();
  }, [choosing, scope, request.startDate, request.endDate]);

  function openExport() {
    setScope(filtered ? 'filtered' : 'all');
    setFormat('csv');
    setChoosing(true);
  }

  function submitExport(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setChoosing(false);
    void exportFile(format, scope);
  }

  // Fetched directly, not through the generated function, to read the server's dated filename.
  async function exportFile(format: Format, scope: Scope) {
    if (exportRef.current) return;
    setExportError(null);
    const ctrl = new AbortController();
    exportRef.current = ctrl;
    setExporting(format);
    try {
      const response = await fetch(getExportWaitlistContactsUrl(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Hablar-Intent': 'admin' },
        credentials: 'same-origin',
        cache: 'no-store',
        // No dates means every contact.
        body: JSON.stringify(scope === 'filtered' ? { format, startDate: request.startDate, endDate: request.endDate } : { format }),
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
          <button type="button" className="aw-btn aw-filter-toggle" onClick={() => setFiltersOpen((open) => !open)}
            aria-expanded={filtersOpen} aria-controls="aw-waitlist-filters"
            aria-label={`${filtersOpen ? 'Hide' : 'Show'} filters${filtered ? ' (date range applied)' : ''}`}
            data-testid="button-toggle-waitlist-filters">
            <Filter size={16} aria-hidden="true" />
            {filtered && <span className="aw-filter-dot" aria-hidden="true" />}
          </button>
          <button type="button" className="aw-btn" onClick={refresh} disabled={loading} data-testid="button-refresh-waitlist">
            <RefreshCw size={16} aria-hidden="true" className={loading ? 'aw-spin' : undefined} /> Refresh
          </button>
          <button ref={exportButton} type="button" className="aw-btn" onClick={openExport} disabled={exporting !== null}
            aria-haspopup="dialog" aria-busy={exporting !== null} data-testid="button-export-waitlist">
            {exporting
              ? <RefreshCw size={16} aria-hidden="true" className="aw-spin" />
              : <Download size={16} aria-hidden="true" />}
            {exporting ? `Exporting ${FORMATS.find((option) => option.format === exporting)?.name}…` : 'Export'}
          </button>
        </div>
      </div>

      <form id="aw-waitlist-filters" className="aw-filters" hidden={!filtersOpen} onSubmit={applyRange} noValidate aria-label="Filter by signup date">
        <div className="aw-filter-field">
          <label htmlFor="aw-signup-start">From (signup date)</label>
          <input id="aw-signup-start" ref={startRef} type="date" value={draft.startDate} max={draft.endDate || undefined}
            onChange={(e) => changeDraft({ startDate: e.target.value })} aria-invalid={!!rangeError}
            aria-describedby={rangeError ? 'aw-signup-range-error' : undefined} data-testid="input-signup-start-date" />
        </div>
        <div className="aw-filter-field">
          <label htmlFor="aw-signup-end">To (inclusive)</label>
          <input id="aw-signup-end" ref={endRef} type="date" value={draft.endDate} min={draft.startDate || undefined}
            onChange={(e) => changeDraft({ endDate: e.target.value })} aria-invalid={!!rangeError}
            aria-describedby={rangeError ? 'aw-signup-range-error' : undefined} data-testid="input-signup-end-date" />
        </div>
        <div className="aw-filter-actions">
          <button type="submit" className="aw-btn aw-btn--primary" disabled={loading} data-testid="button-apply-signup-dates">Apply</button>
          <button type="button" className="aw-btn" onClick={clearRange} disabled={loading} data-testid="button-clear-signup-dates">Clear</button>
        </div>
        {rangeError && <p id="aw-signup-range-error" className="form-status form-status--error aw-filter-error" role="alert">{rangeError}</p>}
      </form>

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

      <DialogPrimitive.Root open={choosing} onOpenChange={setChoosing}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="lm-overlay" />
          <DialogPrimitive.Content className="lm-dialog" data-testid="dialog-export"
            onCloseAutoFocus={(e) => { e.preventDefault(); focusAfter(exportButton.current); }}>
            <DialogHeading icon={Download} tone="edit" title="Export waitlist">
              Choose which contacts to export and the file type.
            </DialogHeading>
            <form onSubmit={submitExport} className="lm-form">
              <fieldset className="aw-choices">
                <legend className="lm-label">Contacts</legend>
                <label className="aw-choice">
                  <input type="radio" name="aw-export-scope" checked={scope === 'filtered'} disabled={!filtered}
                    onChange={() => setScope('filtered')} aria-describedby={filtered ? undefined : 'aw-export-scope-hint'}
                    data-testid="radio-export-filtered" />
                  Filtered entries
                </label>
                <label className="aw-choice">
                  <input type="radio" name="aw-export-scope" checked={scope === 'all'} onChange={() => setScope('all')} data-testid="radio-export-all" />
                  All entries
                </label>
                {!filtered && <p id="aw-export-scope-hint" className="aw-muted">Apply a date filter to export filtered entries.</p>}
              </fieldset>
              <fieldset className="aw-choices">
                <legend className="lm-label">File type</legend>
                {FORMATS.map((option) => (
                  <label key={option.format} className="aw-choice">
                    <input type="radio" name="aw-export-format" checked={format === option.format}
                      onChange={() => setFormat(option.format)} data-testid={`radio-export-${option.format}`} />
                    {option.name}
                  </label>
                ))}
              </fieldset>
              <p className="aw-muted" role="status" data-testid="text-export-count">
                {exportCount.kind === 'loading' && 'Checking how many contacts this export will include…'}
                {exportCount.kind === 'ok' && `This export will include ${exportCount.count} contact${exportCount.count === 1 ? '' : 's'}.`}
                {exportCount.kind === 'error' && 'Could not check the matching count. You can still export.'}
              </p>
              <div className="lm-dialog-actions">
                <DialogPrimitive.Close asChild>
                  <button type="button" className="aw-btn" data-testid="button-cancel-export">Cancel</button>
                </DialogPrimitive.Close>
                <button type="submit" className="aw-btn aw-btn--primary" data-testid="button-confirm-export">Export</button>
              </div>
            </form>
            <DialogPrimitive.Close className="lm-close" aria-label="Close"><X size={18} aria-hidden="true" /></DialogPrimitive.Close>
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>
    </section>
  );
}
