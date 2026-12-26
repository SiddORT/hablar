import { useEffect, useRef, useState, type FormEvent } from 'react';
import { getSignupCredit, updateSignupCredit, type SignupCredit } from '@workspace/api-client-react';
import { TablePager } from '@/components/table-pager';
import { Rainbow } from '@/components/rainbow-text';
import { notify } from '@/hooks/use-toast';

const MAX_COINS = 1_000_000;

function problemWith(text: string): string | null {
  if (!text) return 'Enter the number of HABLAR coins.';
  if (!/^\d+$/.test(text)) return 'Enter a whole number of HABLAR coins, 0 or more, without decimals.';
  if (Number(text) > MAX_COINS) return `Enter no more than ${MAX_COINS.toLocaleString('en-US')} HABLAR coins.`;
  return null;
}

function statusOf(error: unknown): number | undefined {
  const s = (error as { status?: unknown } | null)?.status;
  return typeof s === 'number' ? s : undefined;
}

type Props = {
  onAuthLost: (message: string) => void;
  when: (value: string | null | undefined) => string;
};

export function SignupCreditSettings({ onAuthLost, when }: Props) {
  const [request, setRequest] = useState({ page: 1, pageSize: 10 });
  const [data, setData] = useState<SignupCredit | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  // Null until the saved value is first known, so reloading history never overwrites typing.
  const [draft, setDraft] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const authRef = useRef(onAuthLost);
  authRef.current = onAuthLost;

  useEffect(() => {
    const ctrl = new AbortController();
    setLoading(true);
    setLoadError(false);
    getSignupCredit(request, { credentials: 'same-origin', cache: 'no-store', signal: ctrl.signal })
      .then((next) => {
        if (ctrl.signal.aborted) return;
        setData(next);
        setDraft((current) => current ?? String(next.coins));
        setLoading(false);
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        if (statusOf(err) === 401) { authRef.current('You were signed out. Please sign in again.'); return; }
        setLoadError(true);
        setLoading(false);
      });
    return () => ctrl.abort();
  }, [request]);

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (draft === null || saving) return;
    const text = draft.trim();
    const found = problemWith(text);
    setProblem(found);
    if (found) return;
    setSaving(true);
    try {
      const saved = await updateSignupCredit({ coins: Number(text) }, { headers: { 'X-Hablar-Intent': 'admin' }, credentials: 'same-origin' });
      setDraft(String(saved.coins));
      notify('success', saved.changed ? 'Signup credit saved.' : 'No change. That is already the signup credit.');
      // Show the newest entry, and the value as the server now holds it.
      setRequest((r) => ({ ...r, page: 1 }));
    } catch (err) {
      if (statusOf(err) === 401) { authRef.current('Your session ended. Please sign in again.'); return; }
      if (statusOf(err) === 422) setProblem(`Enter a whole number of HABLAR coins from 0 to ${MAX_COINS.toLocaleString('en-US')}.`);
      else notify('error', 'Signup credit could not be saved. Please try again.');
    } finally {
      setSaving(false);
    }
  }

  if (!data || draft === null) {
    return loadError ? (
      <div className="aw-state" role="alert">
        <p>We could not load the signup credit.</p>
        <button type="button" className="aw-btn" onClick={() => setRequest((r) => ({ ...r }))}>Try again</button>
      </div>
    ) : <p className="aw-muted" role="status">Loading signup credit…</p>;
  }

  return (
    <div className="aw-settings-general">
      <form className="aw-settings-general" onSubmit={save} noValidate>
        <section className="aw-settings aw-settings-general-card" aria-labelledby="signup-credit-heading">
          <h3 id="signup-credit-heading"><Rainbow>Initial signup credit</Rainbow></h3>
          <p className="aw-settings-note" data-testid="text-signup-credit-note">Coins will be given once caller registration is available. No coins are being granted now.</p>
          <div className="aw-settings-field">
            <label htmlFor="signup-credit-coins">HABLAR coins</label>
            <input id="signup-credit-coins" className="lm-input" type="text" inputMode="numeric" autoComplete="off" value={draft}
              onChange={(event) => { setDraft(event.target.value); setProblem(null); }}
              aria-invalid={problem ? true : undefined} aria-describedby={problem ? 'signup-credit-problem' : undefined}
              data-testid="input-signup-credit" />
            {problem && <p id="signup-credit-problem" className="form-status form-status--error" role="alert">{problem}</p>}
          </div>
        </section>
        <button type="submit" className="aw-btn aw-btn--primary" disabled={saving} data-testid="button-save-signup-credit">{saving ? 'Saving…' : 'Save signup credit'}</button>
      </form>

      <section className="aw-settings aw-settings-general-card aw-credit-history" aria-labelledby="signup-credit-history-heading">
        <h3 id="signup-credit-history-heading"><Rainbow>Change history</Rainbow></h3>
        {loadError ? (
          <div className="aw-state" role="alert">
            <p>We could not load the change history.</p>
            <button type="button" className="aw-btn" onClick={() => setRequest((r) => ({ ...r }))}>Try again</button>
          </div>
        ) : data.total === 0 ? (
          <p className="aw-muted" data-testid="text-signup-credit-empty">No changes yet.</p>
        ) : (
          <>
            <div className="aw-table-wrap" role="region" aria-label="Signup credit history table" tabIndex={0} aria-busy={loading}>
              <table className="aw-table aw-contacts">
                <thead>
                  <tr>
                    <th scope="col">Previous value</th>
                    <th scope="col">New value</th>
                    <th scope="col">Changed by</th>
                    <th scope="col">Date and time</th>
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((change) => (
                    <tr key={change.id} data-testid={`row-signup-credit-${change.id}`}>
                      <td>{change.previousValue.toLocaleString('en-US')}</td>
                      <td>{change.newValue.toLocaleString('en-US')}</td>
                      <td>{change.changedBy ?? <span className="aw-muted">Not recorded</span>}</td>
                      <td>{when(change.changedAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <TablePager id="signup-credit" label="Signup credit history pages" page={data.page} pageSize={request.pageSize} disabled={loading}
              onPageSize={(pageSize) => setRequest({ page: 1, pageSize })}
              onPrevious={() => setRequest((r) => ({ ...r, page: data.page - 1 }))}
              onNext={() => setRequest((r) => ({ ...r, page: data.page + 1 }))}
              previousDisabled={loading || data.page <= 1} nextDisabled={loading || data.page >= data.totalPages} />
          </>
        )}
      </section>
    </div>
  );
}
