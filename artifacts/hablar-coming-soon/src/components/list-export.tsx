import { useEffect, useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react';
import type { WaitlistExportInput } from '@workspace/api-client-react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { Download, Filter, RefreshCw, X } from 'lucide-react';
import { DialogHeading, useReturnFocus } from '@/components/admin-dialogs';

/* The date filter and export window shared by the Waitlist and Download Logs pages. */

export type AppliedRange = { startDate?: string; endDate?: string };
type Format = WaitlistExportInput['format'];
type Scope = 'filtered' | 'all';
type Range = { startDate: string; endDate: string };
type CountState = { kind: 'loading' } | { kind: 'ok'; count: number } | { kind: 'error' };
const NO_DATES: Range = { startDate: '', endDate: '' };
const FORMATS: { format: Format; name: string }[] = [{ format: 'csv', name: 'CSV' }, { format: 'xlsx', name: 'Excel' }];

export function FilterToggle({ open, filtered, onToggle, controls, testId }: {
  open: boolean; filtered: boolean; onToggle: () => void; controls: string; testId: string;
}) {
  return (
    <button type="button" className="aw-btn aw-filter-toggle" onClick={onToggle}
      aria-expanded={open} aria-controls={controls}
      aria-label={`${open ? 'Hide' : 'Show'} filters${filtered ? ' (filters applied)' : ''}`}
      data-testid={testId}>
      <Filter size={16} aria-hidden="true" />
      {filtered && <span className="aw-filter-dot" aria-hidden="true" />}
    </button>
  );
}

type FilterProps = {
  id: string;
  /** Names the date being filtered, e.g. "signup". Used in labels, ids and test ids. */
  noun: string;
  open: boolean;
  filtered: boolean;
  disabled: boolean;
  onApply: (range: AppliedRange) => void;
  onClear: () => void;
};

/** What is typed stays a draft until Apply. Stays mounted while collapsed, so the draft is kept. */
export function DateRangeFilter({ id, noun, open, filtered, disabled, onApply, onClear }: FilterProps) {
  const [draft, setDraft] = useState(NO_DATES);
  const [rangeError, setRangeError] = useState<string | null>(null);
  const startRef = useRef<HTMLInputElement>(null);
  const endRef = useRef<HTMLInputElement>(null);
  const errorId = `aw-${noun}-range-error`;

  function changeDraft(next: Partial<Range>) {
    setDraft((d) => ({ ...d, ...next }));
    setRangeError(null);
  }

  function apply(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const { startDate, endDate } = draft;
    // A half-typed date reads as blank, which would silently match everything.
    const invalid = [startRef, endRef].some((ref) => ref.current?.validity.badInput)
      || [startDate, endDate].some((value) => value && !/^\d{4}-\d\d-\d\d$/.test(value))
      ? 'Enter complete, valid dates or clear them.'
      : startDate && endDate && startDate > endDate
        ? 'Start date must be on or before end date.'
        : null;
    setRangeError(invalid);
    if (invalid) return;
    onApply({ startDate: startDate || undefined, endDate: endDate || undefined });
  }

  function clear() {
    // Also wipe half-typed dates, which state holds as '' already.
    for (const ref of [startRef, endRef]) if (ref.current) ref.current.value = '';
    changeDraft(NO_DATES);
    if (filtered) onClear();
  }

  return (
    <form id={id} className="aw-filters" hidden={!open} onSubmit={apply} noValidate aria-label={`Filter by ${noun} date`}>
      <div className="aw-filter-field">
        <label htmlFor={`aw-${noun}-start`}>From ({noun} date)</label>
        <input id={`aw-${noun}-start`} ref={startRef} type="date" value={draft.startDate} max={draft.endDate || undefined}
          onChange={(e) => changeDraft({ startDate: e.target.value })} aria-invalid={!!rangeError}
          aria-describedby={rangeError ? errorId : undefined} data-testid={`input-${noun}-start-date`} />
      </div>
      <div className="aw-filter-field">
        <label htmlFor={`aw-${noun}-end`}>To (inclusive)</label>
        <input id={`aw-${noun}-end`} ref={endRef} type="date" value={draft.endDate} min={draft.startDate || undefined}
          onChange={(e) => changeDraft({ endDate: e.target.value })} aria-invalid={!!rangeError}
          aria-describedby={rangeError ? errorId : undefined} data-testid={`input-${noun}-end-date`} />
      </div>
      <div className="aw-filter-actions">
        <button type="submit" className="aw-btn aw-btn--primary" disabled={disabled} data-testid={`button-apply-${noun}-dates`}>Apply</button>
        <button type="button" className="aw-btn" onClick={clear} disabled={disabled} data-testid={`button-clear-${noun}-dates`}>Clear</button>
      </div>
      {rangeError && <p id={errorId} className="form-status form-status--error aw-filter-error" role="alert">{rangeError}</p>}
    </form>
  );
}

type ExportOptions = {
  /** Used in test ids and the fallback filename, e.g. "waitlist". */
  id: string;
  title: string;
  description: string;
  legend: string;
  /** What is counted, e.g. "contact". */
  noun: string;
  url: string;
  range: AppliedRange;
  search?: string;
  count: (range: AppliedRange, options: RequestInit) => Promise<{ count: number }>;
  countWithSearch?: (filters: AppliedRange & { search: string }, options: RequestInit) => Promise<{ count: number }>;
  onAuthLost: (message: string) => void;
  onExported?: () => void;
  headingRef: RefObject<HTMLHeadingElement | null>;
};

/** The Export button, its error message and the window that asks for scope and file type. */
export function useListExport(options: ExportOptions): { button: ReactNode; error: ReactNode; dialog: ReactNode } {
  const { id, title, description, legend, noun, url, range, headingRef } = options;
  const { startDate, endDate } = range;
  const search = options.search?.trim() ?? '';
  const filtered = !!(startDate || endDate || search);
  const latest = useRef(options);
  latest.current = options;

  const [exporting, setExporting] = useState<Format | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  // A ref, so a second click is refused even before the buttons re-render as disabled.
  const exportRef = useRef<AbortController | null>(null);
  useEffect(() => () => exportRef.current?.abort(), []);

  const [choosing, setChoosing] = useState(false);
  const [scope, setScope] = useState<Scope>('all');
  const [format, setFormat] = useState<Format>('csv');
  const exportButton = useRef<HTMLButtonElement>(null);
  // The button is disabled while a file is prepared, so focus returns to it afterwards.
  const focusAfter = useReturnFocus(exporting !== null, exportButton, headingRef);

  // How many entries the chosen scope holds, shown before anything is downloaded.
  const [exportCount, setExportCount] = useState<CountState>({ kind: 'loading' });
  useEffect(() => {
    if (!choosing) return;
    const ctrl = new AbortController();
    setExportCount({ kind: 'loading' });
    const dates = scope === 'filtered' ? { startDate, endDate } : {};
    const search = scope === 'filtered' ? latest.current.search?.trim() : undefined;
    const countOptions = {
      headers: { 'X-Hablar-Intent': 'admin' }, credentials: 'same-origin', cache: 'no-store', signal: ctrl.signal,
    } satisfies RequestInit;
    const countPromise = search && latest.current.countWithSearch
      ? latest.current.countWithSearch({ ...dates, search }, countOptions)
      : latest.current.count(dates, countOptions);
    countPromise.then(({ count }) => {
      if (!ctrl.signal.aborted) setExportCount({ kind: 'ok', count });
    }).catch((err) => {
      if (ctrl.signal.aborted) return;
      const status = (err as { status?: unknown } | null)?.status;
      if (status === 401 || status === 403) {
        latest.current.onAuthLost('You were signed out. Please sign in again.');
        return;
      }
      setExportCount({ kind: 'error' });
    });
    return () => ctrl.abort();
  }, [choosing, scope, startDate, endDate, search]);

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
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Hablar-Intent': 'admin' },
        credentials: 'same-origin',
        cache: 'no-store',
        // No dates means every entry.
        body: JSON.stringify(scope === 'filtered'
          ? { format, startDate, endDate, ...(latest.current.search?.trim() ? { search: latest.current.search.trim() } : {}) }
          : { format }),
        signal: ctrl.signal,
      });
      if (response.status === 401 || response.status === 403) {
        latest.current.onAuthLost('You were signed out. Please sign in again.');
        return;
      }
      if (response.status === 413) {
        const body = await response.json().catch(() => null) as { detail?: unknown } | null;
        setExportError(typeof body?.detail === 'string'
          ? body.detail
          : 'This Excel export is too large. Choose CSV or narrow the date range.');
        return;
      }
      if (!response.ok) throw new Error('Export failed');
      const file = await response.blob();
      if (ctrl.signal.aborted) return;
      const objectUrl = URL.createObjectURL(file);
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = /filename="([^"]+)"/.exec(response.headers.get('Content-Disposition') ?? '')?.[1] ?? `hablar-${id}.${format}`;
      document.body.append(link);
      link.click();
      link.remove();
      // Some browsers read the file after the click returns.
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
      latest.current.onExported?.();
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

  return {
    button: (
      <button ref={exportButton} type="button" className="aw-btn" onClick={openExport} disabled={exporting !== null}
        aria-haspopup="dialog" aria-busy={exporting !== null} data-testid={`button-export-${id}`}>
        {exporting
          ? <RefreshCw size={16} aria-hidden="true" className="aw-spin" />
          : <Download size={16} aria-hidden="true" />}
        {exporting ? `Exporting ${FORMATS.find((option) => option.format === exporting)?.name}…` : 'Export'}
      </button>
    ),
    error: exportError && <p className="form-status form-status--error" role="alert" data-testid="text-export-error">{exportError}</p>,
    dialog: (
      <DialogPrimitive.Root open={choosing} onOpenChange={setChoosing}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="lm-overlay" />
          <DialogPrimitive.Content className="lm-dialog ex-dialog" data-testid="dialog-export"
            onCloseAutoFocus={(e) => { e.preventDefault(); focusAfter(exportButton.current); }}>
            <DialogHeading icon={Download} tone="edit" title={title}>
              {description}
            </DialogHeading>
            <form onSubmit={submitExport} className="lm-form">
              <fieldset className="aw-choices">
                <legend className="lm-label">{legend}</legend>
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
                {!filtered && <p id="aw-export-scope-hint" className="aw-muted">Apply a date or search filter to export filtered entries.</p>}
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
                {exportCount.kind === 'loading' && `Checking how many ${noun}s this export will include…`}
                {exportCount.kind === 'ok' && `This export will include ${exportCount.count} ${noun}${exportCount.count === 1 ? '' : 's'}.`}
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
    ),
  };
}
