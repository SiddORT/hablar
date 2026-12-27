import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  getSignupCredit, getSignupValidity, updateSignupCredit, updateSignupValidity,
  type SignupCredit, type SignupValidity, type SignupValidityUnit,
} from '@workspace/api-client-react';
import { ChangeHistoryDrawer } from '@/components/change-history-drawer';
import { HablarCoin } from '@/components/hablar-coin';
import { Rainbow } from '@/components/rainbow-text';
import { ThemedSelect } from '@/components/themed-select';
import { notify } from '@/hooks/use-toast';

const MAX_COINS = 1_000_000;
const UNITS = [{ value: 'days', label: 'Days' }, { value: 'months', label: 'Months' }] as const;
const MAX_VALIDITY: Record<SignupValidityUnit, number> = { days: 3650, months: 120 };

type Duration = { value: number; unit: SignupValidityUnit };
// `saved` is the value the draft started from, so that only edited values are sent.
type Coins = { text: string; saved: number };
type Expiry = { amount: string; unit: SignupValidityUnit; saved: Duration | null };
type Page = { page: number; pageSize: number };

const asDuration = (value: number | null, unit: SignupValidityUnit | null): Duration | null =>
  value === null || unit === null ? null : { value, unit };

const asDraft = (saved: Duration | null, unit: SignupValidityUnit): Expiry =>
  ({ amount: String(saved?.value ?? ''), unit: saved?.unit ?? unit, saved });

const inUnits = (duration: Duration | null) => duration === null ? 'No expiry'
  : `${duration.value.toLocaleString('en-US')} ${duration.value === 1 ? duration.unit.slice(0, -1) : duration.unit}`;

function coinsProblemWith(text: string): string | null {
  if (!text) return 'Enter the number of HABLAR coins.';
  if (!/^\d+$/.test(text)) return 'Enter a whole number of HABLAR coins, 0 or more, without decimals.';
  if (Number(text) > MAX_COINS) return `Enter no more than ${MAX_COINS.toLocaleString('en-US')} HABLAR coins.`;
  return null;
}

const expiryRange = (unit: SignupValidityUnit) =>
  `Enter a whole number of ${unit} from 1 to ${MAX_VALIDITY[unit].toLocaleString('en-US')}, or leave it empty.`;

// Empty is allowed: the coins never expire.
const expiryProblemWith = (text: string, unit: SignupValidityUnit): string | null =>
  !text || /^\d+$/.test(text) && Number(text) >= 1 && Number(text) <= MAX_VALIDITY[unit] ? null : expiryRange(unit);

function statusOf(error: unknown): number | undefined {
  const s = (error as { status?: unknown } | null)?.status;
  return typeof s === 'number' ? s : undefined;
}

/** A saved setting with one page of its change history. */
function useSetting<T>(load: (page: Page, options: RequestInit) => Promise<T>, onLoaded: (data: T) => void, onAuthLost: (message: string) => void) {
  const [request, setRequest] = useState<Page>({ page: 1, pageSize: 10 });
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const authRef = useRef(onAuthLost);
  authRef.current = onAuthLost;

  useEffect(() => {
    const ctrl = new AbortController();
    setLoading(true);
    setLoadError(false);
    load(request, { credentials: 'same-origin', cache: 'no-store', signal: ctrl.signal })
      .then((next) => {
        if (ctrl.signal.aborted) return;
        setData(next);
        onLoaded(next);
        setLoading(false);
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        if (statusOf(err) === 401) { authRef.current('You were signed out. Please sign in again.'); return; }
        setLoadError(true);
        setLoading(false);
      });
    return () => ctrl.abort();
    // Only a new page request reloads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request]);

  return { request, setRequest, data, setData, loading, loadError };
}

type Props = {
  onAuthLost: (message: string) => void;
  when: (value: string | null | undefined) => string;
};

export function SignupCreditSettings({ onAuthLost, when }: Props) {
  // Null until the saved value is first known, so reloading history never overwrites typing.
  const [coins, setCoins] = useState<Coins | null>(null);
  const [expiry, setExpiry] = useState<Expiry | null>(null);
  const [coinsProblem, setCoinsProblem] = useState<string | null>(null);
  const [expiryProblem, setExpiryProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const credit = useSetting<SignupCredit>(getSignupCredit,
    (next) => setCoins((current) => current ?? { text: String(next.coins), saved: next.coins }), onAuthLost);
  const validity = useSetting<SignupValidity>(getSignupValidity,
    (next) => setExpiry((current) => current ?? asDraft(asDuration(next.value, next.unit), 'days')), onAuthLost);

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (coins === null || expiry === null || saving) return;
    const coinsText = coins.text.trim();
    const amount = expiry.amount.trim();
    const { unit } = expiry;
    const foundCoins = coinsProblemWith(coinsText);
    const foundExpiry = expiryProblemWith(amount, unit);
    setCoinsProblem(foundCoins);
    setExpiryProblem(foundExpiry);
    if (foundCoins || foundExpiry) return;
    setSaving(true);
    const options = { headers: { 'X-Hablar-Intent': 'admin' }, credentials: 'same-origin' as const };
    // Sending only edited values leaves alone a newer change to the other one made elsewhere.
    const nextCoins = Number(coinsText);
    const nextValue = amount ? Number(amount) : null;
    const sendCoins = nextCoins !== coins.saved;
    const sendExpiry = nextValue !== (expiry.saved?.value ?? null) || nextValue !== null && unit !== expiry.saved?.unit;
    // The two values keep separate histories, so they are saved one after the other.
    let coinsSaved = false;
    let sending: 'coins' | 'expiry' = 'coins';
    try {
      let changed = false;
      if (sendCoins) {
        const saved = await updateSignupCredit({ coins: nextCoins }, options);
        coinsSaved = true;
        changed = saved.changed;
        setCoins({ text: String(saved.coins), saved: saved.coins });
        // Show the value as the server now holds it. Older history rows are dropped until reloaded.
        if (saved.changed) credit.setData((current) => current && { ...current, coins: saved.coins, items: [] });
        credit.setRequest((r) => ({ ...r, page: 1 }));
      }
      if (sendExpiry) {
        sending = 'expiry';
        const saved = await updateSignupValidity({ value: nextValue, unit }, options);
        changed = changed || saved.changed;
        setExpiry(asDraft(asDuration(saved.value, saved.unit), unit));
        if (saved.changed) validity.setData((current) => current && { ...current, value: saved.value, unit: saved.unit, items: [] });
        validity.setRequest((r) => ({ ...r, page: 1 }));
      }
      notify('success', changed ? 'Signup credit saved.' : 'No change. That is already the signup credit and expiry.');
    } catch (err) {
      if (statusOf(err) === 401) { onAuthLost('Your session ended. Please sign in again.'); return; }
      if (statusOf(err) === 422) {
        if (sending === 'expiry') setExpiryProblem(expiryRange(unit));
        else setCoinsProblem(`Enter a whole number of HABLAR coins from 0 to ${MAX_COINS.toLocaleString('en-US')}.`);
      }
      notify('error', coinsSaved ? 'The coin amount was saved, but the expiry was not. Please try again.' : 'Signup credit could not be saved. Please try again.');
    } finally {
      setSaving(false);
    }
  }

  if (!credit.data || !validity.data || coins === null || expiry === null) {
    return credit.loadError || validity.loadError ? (
      <div className="aw-state" role="alert">
        <p>We could not load the signup credit.</p>
        <button type="button" className="aw-btn" onClick={() => { credit.setRequest((r) => ({ ...r })); validity.setRequest((r) => ({ ...r })); }}>Try again</button>
      </div>
    ) : <p className="aw-muted" role="status">Loading signup credit…</p>;
  }

  const history = validity.data;
  return (
    <section className="aw-settings aw-settings-general-card" aria-labelledby="signup-credit-heading">
      <div className="aw-settings-card-head">
        <h3 id="signup-credit-heading"><Rainbow>Initial signup credit</Rainbow></h3>
        <div className="aw-settings-card-actions">
          <ChangeHistoryDrawer id="signup-credit" setting="Initial signup credit" label="Signup credit history" buttonLabel="Coin history"
            data={credit.data} loading={credit.loading} loadError={credit.loadError} request={credit.request} onRequest={credit.setRequest}
            formatValue={(value: number) => value.toLocaleString('en-US')} when={when} />
          <ChangeHistoryDrawer id="signup-validity" setting="Signup coin expiry" label="Signup coin expiry history" buttonLabel="Expiry history"
            data={{ ...history, items: history.items.map((item) => ({ ...item,
              previousValue: asDuration(item.previousValue, item.previousUnit), newValue: asDuration(item.newValue, item.newUnit) })) }}
            loading={validity.loading} loadError={validity.loadError} request={validity.request} onRequest={validity.setRequest}
            formatValue={inUnits} when={when} />
        </div>
      </div>
      <figure className="aw-settings-coin">
        <HablarCoin size={128} />
        <figcaption>HABLAR coin</figcaption>
      </figure>
      <form className="aw-settings-card-form" onSubmit={save} noValidate>
        <p className="aw-settings-note" data-testid="text-signup-credit-note">New callers receive these coins on registration. Changes do not affect existing balances or the expiry of coins already granted.</p>
        <p className="aw-muted" data-testid="text-signup-validity-current">Current expiry: {inUnits(asDuration(history.value, history.unit))}</p>
        <div className="aw-settings-field">
          <label htmlFor="signup-credit-coins">HABLAR coins</label>
          <input id="signup-credit-coins" className="lm-input" type="text" inputMode="numeric" autoComplete="off" value={coins.text}
            onChange={(event) => { setCoins({ ...coins, text: event.target.value }); setCoinsProblem(null); }}
            aria-invalid={coinsProblem ? true : undefined} aria-describedby={coinsProblem ? 'signup-credit-problem' : undefined}
            data-testid="input-signup-credit" />
          {coinsProblem && <p id="signup-credit-problem" className="form-status form-status--error" role="alert">{coinsProblem}</p>}
        </div>
        <div className="aw-settings-field">
          <label htmlFor="signup-validity-value">Coins expire after</label>
          <div className="aw-talk-time-row">
            <input id="signup-validity-value" className="lm-input" type="text" inputMode="numeric" autoComplete="off" placeholder="Never" value={expiry.amount}
              onChange={(event) => { setExpiry({ ...expiry, amount: event.target.value }); setExpiryProblem(null); }}
              aria-invalid={expiryProblem ? true : undefined} aria-describedby={expiryProblem ? 'signup-validity-hint signup-validity-problem' : 'signup-validity-hint'}
              data-testid="input-signup-validity" />
            <label className="sr-only" htmlFor="signup-validity-unit">Expiry unit</label>
            <ThemedSelect id="signup-validity-unit" value={expiry.unit} options={UNITS} data-testid="select-signup-validity-unit"
              onChange={(unit) => { setExpiry({ ...expiry, unit }); setExpiryProblem(null); }} />
          </div>
          <span id="signup-validity-hint" className="aw-muted">Leave empty if the coins should never expire.</span>
          {expiryProblem && <p id="signup-validity-problem" className="form-status form-status--error" role="alert">{expiryProblem}</p>}
        </div>
        <button type="submit" className="aw-btn aw-btn--primary" disabled={saving} data-testid="button-save-signup-credit">{saving ? 'Saving…' : 'Save signup credit'}</button>
      </form>
    </section>
  );
}
