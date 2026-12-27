import { useEffect, useRef, useState, type FormEvent } from 'react';
import { getSignupValidity, updateSignupValidity, type SignupValidity } from '@workspace/api-client-react';
import { ChangeHistoryDrawer } from '@/components/change-history-drawer';
import { Rainbow } from '@/components/rainbow-text';
import { notify } from '@/hooks/use-toast';

const MAX_DAYS = 3650;

function problemWith(text: string): string | null {
  if (!text) return 'Enter the number of days.';
  if (!/^\d+$/.test(text) || Number(text) < 1 || Number(text) > MAX_DAYS) return `Enter a whole number of days from 1 to ${MAX_DAYS.toLocaleString('en-US')}.`;
  return null;
}

const inDays = (days: number | null) => days === null ? 'No expiry' : `${days.toLocaleString('en-US')} ${days === 1 ? 'day' : 'days'}`;

function statusOf(error: unknown): number | undefined {
  const s = (error as { status?: unknown } | null)?.status;
  return typeof s === 'number' ? s : undefined;
}

type Props = {
  onAuthLost: (message: string) => void;
  when: (value: string | null | undefined) => string;
};

export function SignupValiditySettings({ onAuthLost, when }: Props) {
  const [request, setRequest] = useState({ page: 1, pageSize: 10 });
  const [data, setData] = useState<SignupValidity | null>(null);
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
    getSignupValidity(request, { credentials: 'same-origin', cache: 'no-store', signal: ctrl.signal })
      .then((next) => {
        if (ctrl.signal.aborted) return;
        setData(next);
        setDraft((current) => current ?? String(next.days ?? ''));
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
      const saved = await updateSignupValidity({ days: Number(text) }, { headers: { 'X-Hablar-Intent': 'admin' }, credentials: 'same-origin' });
      setDraft(String(saved.days));
      notify('success', saved.changed ? 'Signup coin validity saved.' : 'No change. That is already the signup coin validity.');
      // Show the newest entry, and the value as the server now holds it. Older rows are dropped until then.
      if (saved.changed) setData((current) => current && { ...current, days: saved.days, items: [] });
      setRequest((r) => ({ ...r, page: 1 }));
    } catch (err) {
      if (statusOf(err) === 401) { authRef.current('Your session ended. Please sign in again.'); return; }
      if (statusOf(err) === 422) setProblem(`Enter a whole number of days from 1 to ${MAX_DAYS.toLocaleString('en-US')}.`);
      else notify('error', 'Signup coin validity could not be saved. Please try again.');
    } finally {
      setSaving(false);
    }
  }

  if (!data || draft === null) {
    return loadError ? (
      <div className="aw-state" role="alert">
        <p>We could not load the signup coin validity.</p>
        <button type="button" className="aw-btn" onClick={() => setRequest((r) => ({ ...r }))}>Try again</button>
      </div>
    ) : <p className="aw-muted" role="status">Loading signup coin validity…</p>;
  }

  return (
    <section className="aw-settings aw-settings-general-card" aria-labelledby="signup-validity-heading">
      <div className="aw-settings-card-head">
        <h3 id="signup-validity-heading"><Rainbow>Signup coin validity</Rainbow></h3>
        <ChangeHistoryDrawer id="signup-validity" setting="Signup coin validity" label="Signup coin validity history"
          data={data} loading={loading} loadError={loadError} request={request} onRequest={setRequest}
          formatValue={inDays} when={when} />
      </div>
      <form className="aw-settings-card-form" onSubmit={save} noValidate>
        <p className="aw-settings-note" data-testid="text-signup-validity-note">New signup coins expire this many days after registration. Coins already granted keep their expiry.</p>
        <p className="aw-muted" data-testid="text-signup-validity-current">Current validity: {inDays(data.days)}</p>
        <div className="aw-settings-field">
          <label htmlFor="signup-validity-days">Days</label>
          <input id="signup-validity-days" className="lm-input" type="text" inputMode="numeric" autoComplete="off" value={draft}
            onChange={(event) => { setDraft(event.target.value); setProblem(null); }}
            aria-invalid={problem ? true : undefined} aria-describedby={problem ? 'signup-validity-problem' : undefined}
            data-testid="input-signup-validity" />
          {problem && <p id="signup-validity-problem" className="form-status form-status--error" role="alert">{problem}</p>}
        </div>
        <button type="submit" className="aw-btn aw-btn--primary" disabled={saving} data-testid="button-save-signup-validity">{saving ? 'Saving…' : 'Save validity'}</button>
      </form>
    </section>
  );
}
