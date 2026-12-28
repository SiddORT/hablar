import { useEffect, useRef, useState } from 'react';
import { getListenerWalletCredits, type ListenerWalletCredit } from '@workspace/api-client-react';
import { Coins } from 'lucide-react';
import { Rainbow } from '@/components/rainbow-text';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet';

type Props = {
  callerId: string;
  callerName: string;
  onAuthLost: (message: string) => void;
  when: (value: string) => string;
};

export function WalletCreditsDrawer({ callerId, callerName, onAuthLost, when }: Props) {
  const [open, setOpen] = useState(false);
  const [credits, setCredits] = useState<ListenerWalletCredit[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const authRef = useRef(onAuthLost);
  authRef.current = onAuthLost;

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setLoading(true);
    setError(false);
    getListenerWalletCredits(callerId, {
      credentials: 'same-origin',
      signal: controller.signal,
    }).then((result) => {
      if (controller.signal.aborted) return;
      setCredits(result.items);
      setLoading(false);
    }).catch((err) => {
      if (controller.signal.aborted) return;
      setLoading(false);
      setError(true);
      const status = (err as { status?: number }).status;
      if (status === 401 || status === 403) {
        authRef.current('You were signed out. Please sign in again.');
      }
    });
    return () => controller.abort();
  }, [callerId, open, retry]);

  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>
        <button type="button" className="aw-btn aw-btn--sm" data-testid={`button-wallet-history-${callerId}`}>
          <Coins size={14} aria-hidden="true" /> History
        </button>
      </SheetTrigger>
      <SheetContent side="right" className="aw-drawer aw-history-drawer" data-testid={`drawer-wallet-history-${callerId}`}>
        <SheetHeader className="aw-drawer-head">
          <SheetTitle className="aw-drawer-title"><Rainbow>Wallet history</Rainbow></SheetTitle>
          <SheetDescription className="aw-muted">Coin credits and expiries for {callerName}.</SheetDescription>
        </SheetHeader>
        <div className="aw-drawer-body" aria-busy={loading}>
          {loading ? (
            <p className="aw-muted" role="status">Loading wallet history…</p>
          ) : error ? (
            <div className="aw-state" role="alert" data-testid={`status-wallet-history-error-${callerId}`}>
              <p>We could not load this wallet’s history.</p>
              <button type="button" className="aw-btn" onClick={() => setRetry((count) => count + 1)}
                data-testid={`button-retry-wallet-history-${callerId}`}>Try again</button>
            </div>
          ) : credits.length === 0 ? (
            <p className="aw-muted" data-testid={`text-wallet-history-empty-${callerId}`}>
              No wallet credits recorded.
            </p>
          ) : (
            <div className="aw-table-wrap" role="region" aria-label={`Wallet history for ${callerName}`} tabIndex={0}>
              <table className="aw-table aw-contacts" data-testid={`table-wallet-history-${callerId}`}>
                <thead>
                  <tr>
                    <th scope="col" className="lm-sr">Sr. No.</th>
                    <th scope="col">Amount</th>
                    <th scope="col">Type</th>
                    <th scope="col">Date</th>
                    <th scope="col">Expires</th>
                  </tr>
                </thead>
                <tbody>
                  {credits.map((credit, index) => (
                    <tr key={`${credit.createdAt}-${index}`} data-testid={`row-wallet-credit-${callerId}-${index}`}>
                      <td className="lm-sr">{index + 1}</td>
                      <td data-testid={`text-wallet-credit-amount-${callerId}-${index}`}>
                        {credit.kind === 'expiry' ? '−' : ''}{credit.coins.toLocaleString('en-US')} coins
                      </td>
                      <td>{credit.kind === 'signup' ? 'Signup' : 'Expired'}</td>
                      <td>{when(credit.createdAt)}</td>
                      <td data-testid={`text-wallet-credit-expiry-${callerId}-${index}`}>
                        {credit.kind === 'expiry' ? '—' : credit.expiresAt ? when(credit.expiresAt) : credit.coins ? 'No expiry' : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
