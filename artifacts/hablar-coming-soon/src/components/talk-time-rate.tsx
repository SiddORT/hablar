import { useEffect, useRef, useState, type FormEvent } from 'react';
import { getTalkTimeRate, updateTalkTimeRate, type TalkTimeRate, type TalkTimeUnit } from '@workspace/api-client-react';
import { ChangeHistoryDrawer } from '@/components/change-history-drawer';
import { Rainbow } from '@/components/rainbow-text';
import { ThemedSelect } from '@/components/themed-select';
import { notify } from '@/hooks/use-toast';

const UNITS = [{ value: 'seconds', label: 'Seconds' }, { value: 'minutes', label: 'Minutes' }] as const;
const MAX_VALUES: Record<TalkTimeUnit, number> = { seconds: 86_400, minutes: 1_440 }; // 24 hours per coin

type Duration = { value: number; unit: TalkTimeUnit };
type Draft = { amount: string; unit: TalkTimeUnit };

const oneOf = (unit: TalkTimeUnit) => unit.slice(0, -1);
const asDuration = (value: number | null, unit: TalkTimeUnit | null): Duration | null =>
  value === null || unit === null ? null : { value, unit };

function problemWith(text: string, unit: TalkTimeUnit): string | null {
  if (!text) return `Enter the number of ${unit}.`;
  if (!/^\d+$/.test(text)) return `Enter a whole number of ${unit}, 1 or more, without decimals.`;
  if (Number(text) < 1) return `Enter 1 ${oneOf(unit)} or more.`;
  if (Number(text) > MAX_VALUES[unit]) return `Enter no more than ${MAX_VALUES[unit].toLocaleString('en-US')} ${unit} (24 hours).`;
  return null;
}

function inUnits(duration: Duration | null) {
  if (duration === null) return <span className="aw-muted">Not set</span>;
  return `${duration.value.toLocaleString('en-US')} ${duration.value === 1 ? oneOf(duration.unit) : duration.unit}`;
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
  const [draft, setDraft] = useState<Draft | null>(null);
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
        setDraft((current) => current ?? { amount: String(next.value ?? ''), unit: next.unit ?? 'minutes' });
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
    const text = draft.amount.trim();
    const { unit } = draft;
    const found = problemWith(text, unit);
    setProblem(found);
    if (found) return;
    setSaving(true);
    try {
      const saved = await updateTalkTimeRate({ value: Number(text), unit }, { headers: { 'X-Hablar-Intent': 'admin' }, credentials: 'same-origin' });
      setDraft({ amount: String(saved.value), unit: saved.unit });
      // The save is confirmed, so show it even if reloading the history fails.
      setData((current) => current && { ...current, value: saved.value, unit: saved.unit, items: saved.changed ? [] : current.items });
      notify('success', saved.changed ? 'Talk time rate saved.' : 'No change. That is already the talk time rate.');
      // Show the newest entry, and the value as the server now holds it. Older rows are dropped until then.
      setRequest((r) => ({ ...r, page: 1 }));
    } catch (err) {
      if (statusOf(err) === 401) { authRef.current('Your session ended. Please sign in again.'); return; }
      if (statusOf(err) === 422) setProblem(`Enter a whole number of ${unit} from 1 to ${MAX_VALUES[unit].toLocaleString('en-US')}.`);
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
            Current rate: {data.value === null ? 'Not set' : <>1 HABLAR coin = {inUnits(asDuration(data.value, data.unit))} of talk time</>}
          </p>
          <div className="aw-settings-field">
            <label htmlFor="talk-time-rate-value">1 HABLAR coin =</label>
            <div className="aw-talk-time-row">
              <input id="talk-time-rate-value" className="lm-input" type="text" inputMode="numeric" autoComplete="off" placeholder="Number" value={draft.amount}
                onChange={(event) => { setDraft({ ...draft, amount: event.target.value }); setProblem(null); }}
                aria-invalid={problem ? true : undefined} aria-describedby={problem ? 'talk-time-rate-suffix talk-time-rate-problem' : 'talk-time-rate-suffix'}
                data-testid="input-talk-time-rate" />
              <label className="sr-only" htmlFor="talk-time-rate-unit">Unit</label>
              <ThemedSelect id="talk-time-rate-unit" value={draft.unit} options={UNITS} data-testid="select-talk-time-rate-unit"
                onChange={(unit) => { setDraft({ ...draft, unit }); setProblem(null); }} />
            </div>
            <span id="talk-time-rate-suffix">of talk time</span>
            {problem && <p id="talk-time-rate-problem" className="form-status form-status--error" role="alert">{problem}</p>}
          </div>
        </section>
        <button type="submit" className="aw-btn aw-btn--primary" disabled={saving} data-testid="button-save-talk-time-rate">{saving ? 'Saving…' : 'Save talk time rate'}</button>
      </form>

      <ChangeHistoryDrawer id="talk-time-rate" setting="Talk time per coin" label="Talk time rate history"
        data={{ ...data, items: data.items.map((item) => ({ ...item,
          previousValue: asDuration(item.previousValue, item.previousUnit), newValue: { value: item.newValue, unit: item.newUnit } })) }} loading={loading} loadError={loadError} request={request} onRequest={setRequest}
        formatValue={inUnits} when={when} />
    </div>
  );
}
