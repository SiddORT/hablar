import type { Dispatch, ReactNode, SetStateAction } from 'react';
import { TablePager } from '@/components/table-pager';
import { Rainbow } from '@/components/rainbow-text';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet';

type Change<V> = { id: number; previousValue: V; newValue: V; changedBy: string | null; changedAt: string };

type Request = { page: number; pageSize: number };

type Props<V> = {
  /** Used in test ids, e.g. "signup-credit". */
  id: string;
  /** The setting this history belongs to, shown under the title. */
  setting: string;
  /** Names the table and its page controls, e.g. "Signup credit history". */
  label: string;
  /** Set when one card has more than one history. */
  buttonLabel?: string;
  data: { items: Change<V>[]; total: number; page: number; pageSize: number; totalPages: number };
  loading: boolean;
  loadError: boolean;
  request: Request;
  onRequest: Dispatch<SetStateAction<Request>>;
  formatValue: (value: V) => ReactNode;
  when: (value: string | null | undefined) => string;
  /** Given together when something else opens the drawer; no button is drawn then. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
};

/** A "Change history" button and the right-side drawer it opens, for settings with an append-only history. */
export function ChangeHistoryDrawer<V>({ id, setting, label, buttonLabel = 'Change history', data, loading, loadError, request, onRequest, formatValue, when, open, onOpenChange }: Props<V>) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      {open === undefined && (
        <SheetTrigger asChild>
          <button type="button" className="aw-btn" data-testid={`button-${id}-history`}>{buttonLabel}</button>
        </SheetTrigger>
      )}
      <SheetContent side="right" className="aw-drawer aw-history-drawer" data-testid={`drawer-${id}-history`}>
        <SheetHeader className="aw-drawer-head">
          <SheetTitle className="aw-drawer-title"><Rainbow>Change history</Rainbow></SheetTitle>
          <SheetDescription className="aw-muted">{setting}</SheetDescription>
        </SheetHeader>
        <div className="aw-drawer-body">
          {loadError ? (
            <div className="aw-state" role="alert">
              <p>We could not load the change history.</p>
              <button type="button" className="aw-btn" onClick={() => onRequest((r) => ({ ...r }))}>Try again</button>
            </div>
          ) : loading && data.items.length === 0 ? (
            <p className="aw-muted" role="status">Loading change history…</p>
          ) : data.total === 0 ? (
            <p className="aw-muted" data-testid={`text-${id}-empty`}>No changes yet.</p>
          ) : (
            <>
              <div className="aw-table-wrap" role="region" aria-label={`${label} table`} tabIndex={0} aria-busy={loading}>
                <table className="aw-table aw-contacts">
                  <thead>
                    <tr>
                      <th scope="col" className="lm-sr">Sr. No.</th>
                      <th scope="col">Previous value</th>
                      <th scope="col">New value</th>
                      <th scope="col">Changed by</th>
                      <th scope="col">Date and time</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.items.map((change, i) => (
                      <tr key={change.id} data-testid={`row-${id}-${change.id}`}>
                        <td className="lm-sr">{(data.page - 1) * data.pageSize + i + 1}</td>
                        <td>{formatValue(change.previousValue)}</td>
                        <td>{formatValue(change.newValue)}</td>
                        <td>{change.changedBy ?? <span className="aw-muted">Not recorded</span>}</td>
                        <td>{when(change.changedAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <TablePager id={id} label={`${label} pages`} page={data.page} pageSize={request.pageSize} disabled={loading}
                onPageSize={(pageSize) => onRequest({ page: 1, pageSize })}
                onPrevious={() => onRequest((r) => ({ ...r, page: data.page - 1 }))}
                onNext={() => onRequest((r) => ({ ...r, page: data.page + 1 }))}
                previousDisabled={loading || data.page <= 1} nextDisabled={loading || data.page >= data.totalPages} />
            </>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
