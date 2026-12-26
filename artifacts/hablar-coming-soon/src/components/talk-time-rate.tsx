import { useEffect, useRef, useState, type FormEvent } from 'react';
import { getTalkTimeRate, updateTalkTimeRate, type TalkTimeRate } from '@workspace/api-client-react';
import { TablePager } from '@/components/table-pager';
import { Rainbow } from '@/components/rainbow-text';
import { notify } from '@/hooks/use-toast';

const MAX_MINUTES = 1440;

function problemWith(text: string): string | null {
  if (!text) return 'Enter the number of minutes.';
  if (!/^\d+$/.test(text)) return 'Enter a whole number of minutes, 1 or more, without decimals.';
  if (Number(text) < 1) return 'Enter 1 minute or more.';
  if (Number(text) > MAX_MINUTES) return `Enter no more than ${MAX_MINUTES.toLocaleString('en-US')} minutes (24 hours).`;
  return null;
}

function inMinutes(value: number | null) {
  if (value === null) return <span className="aw-muted">Not set</span>;
  return `${value.toLocaleString('en-US')} ${value === 1 ? 'minute' : 'minutes'}`;
}

function statusOf(error: unknown): number | undefined {
  const s = (error as { status?: unknown } | null)?.status;
  return typeof s === 'number' ? s : undefined;
}

type Props = {
  onAuthLost: (message: string) => void;
  when: (value: string | null | undefined) => string;
};

export function TalkTimeRateSettings({ onAuthLost, when }: Props) {
  const [request, setRequest] = useState({ page: 1, pageSize: 10 });
  const [data, setData] = useState<TalkTimeRate | null>(null);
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
    getTalkTimeRate(request, { credentials: 'same-origin', cache: 'no-store', signal: ctrl.signal })
      .then((next) => {
        if (ctrl.signal.aborted) return;
        setData(next);
        setDraft((current) => current ?? String(next.minutes ?? ''));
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
      const saved = await updateTalkTimeRate({ minutes: Number(text) }, { headers: { 'X-Hablar-Intent': 'admin' }, credentials: 'same-origin' });
      setDraft(String(saved.minutes));
      // The save is confirmed, so show it even if reloading the history fails.
      setData((current) => current && { ...current, minutes: saved.minutes });
      notify('success', saved.changed ? 'Talk time rate saved.' : 'No change. That is already the talk time rate.');
      // Show the newest entry, and the value as the server now holds it.
      setRequest((r) => ({ ...r, page: 1 }));
    } catch (err) {
      if (statusOf(err) === 401) { authRef.current('Your session ended. Please sign in again.'); return; }
      if (statusOf(err) === 422) setProblem(`Enter a whole number of minutes from 1 to ${MAX_MINUTES.toLocaleString('en-US')}.`);
      else notify('error', 'Talk time rate could not be saved. Please try again.');
    } finally {
      setSaving(false);
    }
  }

  if (!data || draft === null) {
    return loadError ? (
      <div className="aw-state" role="alert">
        <p>We could not load the talk time rate.</p>
        <button type="button" className="aw-btn" onClick={() => setRequest((r) => ({ ...r }))}>Try again</button>
      </div>
    ) : <p className="aw-muted" role="status">Loading talk time rate…</p>;
  }

  return (
    <div className="aw-settings-general">
      <form className="aw-settings-general" onSubmit={save} noValidate>
        <section className="aw-settings aw-settings-general-card" aria-labelledby="talk-time-rate-heading">
          <h3 id="talk-time-rate-heading"><Rainbow>Talk time per coin</Rainbow></h3>
          <p className="aw-settings-note" data-testid="text-talk-time-rate-note">This rate is not used yet. Calls and coin charging are not available.</p>
          <p className="aw-muted" data-testid="text-talk-time-rate-current">
            Current rate: {data.minutes === null ? 'Not set' : <>1 HABLAR coin = {inMinutes(data.minutes)} of talk time</>}
          </p>
          <div className="aw-settings-field">
            <label htmlFor="talk-time-rate-minutes">1 HABLAR coin =</label>
            <input id="talk-time-rate-minutes" className="lm-input" type="text" inputMode="numeric" autoComplete="off" placeholder="Minutes" value={draft}
              onChange={(event) => { setDraft(event.target.value); setProblem(null); }}
              aria-invalid={problem ? true : undefined} aria-describedby={problem ? 'talk-time-rate-unit talk-time-rate-problem' : 'talk-time-rate-unit'}
              data-testid="input-talk-time-rate" />
            <span id="talk-time-rate-unit">minutes of talk time</span>
            {problem && <p id="talk-time-rate-problem" className="form-status form-status--error" role="alert">{problem}</p>}
          </div>
        </section>
        <button type="submit" className="aw-btn aw-btn--primary" disabled={saving} data-testid="button-save-talk-time-rate">{saving ? 'Saving…' : 'Save talk time rate'}</button>
      </form>

      <section className="aw-settings aw-settings-general-card aw-credit-history" aria-labelledby="talk-time-rate-history-heading">
        <h3 id="talk-time-rate-history-heading"><Rainbow>Change history</Rainbow></h3>
        {loadError ? (
          <div className="aw-state" role="alert">
            <p>We could not load the change history.</p>
            <button type="button" className="aw-btn" onClick={() => setRequest((r) => ({ ...r }))}>Try again</button>
          </div>
        ) : data.total === 0 ? (
          <p className="aw-muted" data-testid="text-talk-time-rate-empty">No changes yet.</p>
        ) : (
          <>
            <div className="aw-table-wrap" role="region" aria-label="Talk time rate history table" tabIndex={0} aria-busy={loading}>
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
                    <tr key={change.id} data-testid={`row-talk-time-rate-${change.id}`}>
                      <td>{inMinutes(change.previousValue)}</td>
                      <td>{inMinutes(change.newValue)}</td>
                      <td>{change.changedBy ?? <span className="aw-muted">Not recorded</span>}</td>
                      <td>{when(change.changedAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <TablePager id="talk-time-rate" label="Talk time rate history pages" page={data.page} pageSize={request.pageSize} disabled={loading}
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
