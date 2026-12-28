import { useEffect, useRef, useState } from 'react';
import { getCoinPlanHistory, type CoinPlan, type CoinPlanFieldChange, type CoinPlanHistory } from '@workspace/api-client-react';
import { History } from 'lucide-react';
import { TablePager } from '@/components/table-pager';
import { Rainbow } from '@/components/rainbow-text';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet';

const LABELS: Record<CoinPlanFieldChange['field'], string> = {
  name: 'Name', priceRupees: 'Price', coins: 'Coins', bonusCoins: 'Bonus coins',
  validityDays: 'Validity (days)', displayOrder: 'Display order', status: 'Status',
};
const ACTIONS = { created: 'Created', updated: 'Updated', activated: 'Activated', deactivated: 'Deactivated' };

function shown(field: CoinPlanFieldChange['field'], value: string) {
  if (field === 'name' || field === 'status') return value;
  const number = Number(value).toLocaleString('en-IN');
  return field === 'priceRupees' ? `₹${number}` : number;
}

type Props = { plan: CoinPlan; onAuthLost: (message: string) => void; when: (value: string) => string };

/** Who changed one plan, and what changed, newest first. */
export function PlanHistoryDrawer({ plan, onAuthLost, when }: Props) {
  const [open, setOpen] = useState(false);
  const [request, setRequest] = useState({ page: 1, pageSize: 10 });
  const [data, setData] = useState<CoinPlanHistory | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const authRef = useRef(onAuthLost);
  authRef.current = onAuthLost;

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setLoading(true);
    setError(false);
    getCoinPlanHistory({ planId: plan.id, ...request }, { credentials: 'same-origin', cache: 'no-store', signal: controller.signal })
      .then((next) => {
        if (controller.signal.aborted) return;
        setData(next);
        setLoading(false);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        if ((err as { status?: number }).status === 401) { authRef.current('You were signed out. Please sign in again.'); return; }
        setError(true);
        setLoading(false);
      });
    return () => controller.abort();
  }, [open, request, plan.id]);

  return (
    <Sheet open={open} onOpenChange={(next) => { setOpen(next); if (next) { setData(null); setRequest((r) => ({ ...r, page: 1 })); } }}>
      <SheetTrigger asChild>
        <button type="button" className="aw-btn aw-btn--sm" aria-label={`Change history of ${plan.name}`} data-testid={`button-plan-history-${plan.id}`}>
          <History size={14} aria-hidden="true" /> <span className="lm-lbl">History</span>
        </button>
      </SheetTrigger>
      <SheetContent side="right" className="aw-drawer aw-history-drawer" data-testid="drawer-plan-history">
        <SheetHeader className="aw-drawer-head">
          <SheetTitle className="aw-drawer-title"><Rainbow>Change history</Rainbow></SheetTitle>
          <SheetDescription className="aw-muted">{plan.name}</SheetDescription>
        </SheetHeader>
        <div className="aw-drawer-body" aria-busy={loading}>
          {error ? (
            <div className="aw-state" role="alert">
              <p>We could not load the change history.</p>
              <button type="button" className="aw-btn" onClick={() => setRequest((r) => ({ ...r }))}>Try again</button>
            </div>
          ) : !data ? (
            <p className="aw-muted" role="status">Loading change history…</p>
          ) : (
            <>
              <div className="aw-table-wrap" role="region" aria-label="Plan change history table" tabIndex={0}>
                <table className="aw-table aw-contacts">
                  <thead>
                    <tr>
                      <th scope="col" className="lm-sr">Sr. No.</th>
                      <th scope="col">Date and time</th>
                      <th scope="col">Changed by</th>
                      <th scope="col">What changed</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.items.map((change, i) => (
                      <tr key={change.id} data-testid={`row-plan-change-${change.id}`}>
                        <td className="lm-sr">{(data.page - 1) * data.pageSize + i + 1}</td>
                        <td>{when(change.changedAt)}</td>
                        <td>{change.changedBy ?? <span className="aw-muted">Not recorded</span>}</td>
                        <td>
                          <strong>{ACTIONS[change.action]}</strong>
                          <ul className="cp-changes">
                            {change.changes.map((item) => (
                              <li key={item.field}>
                                {LABELS[item.field]}: {item.from === null ? '' : `${shown(item.field, item.from)} → `}{shown(item.field, item.to)}
                              </li>
                            ))}
                          </ul>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <TablePager id="plan-history" label="Plan change history pages" page={data.page} pageSize={request.pageSize} disabled={loading}
                onPageSize={(pageSize) => setRequest({ page: 1, pageSize })}
                onPrevious={() => setRequest((r) => ({ ...r, page: data.page - 1 }))}
                onNext={() => setRequest((r) => ({ ...r, page: data.page + 1 }))}
                previousDisabled={loading || data.page <= 1} nextDisabled={loading || data.page >= data.totalPages} />
            </>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
