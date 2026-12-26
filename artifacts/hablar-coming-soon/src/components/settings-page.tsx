import { useEffect, useState, type FormEvent } from 'react';
import { getSystemSettings, updateSystemSettings, type SystemSettings } from '@workspace/api-client-react';
import { ThemedSelect } from '@/components/themed-select';
import { formatDateTime, type DisplaySettings } from '@/lib/display-settings';

const DATE_FORMATS: DisplaySettings['dateFormat'][] = ['DD MMM YYYY', 'DD/MM/YYYY', 'MM/DD/YYYY', 'YYYY-MM-DD', 'MMM DD, YYYY'];
const TIME_FORMATS: { value: DisplaySettings['timeFormat']; label: string }[] = [
  { value: '12h', label: '12-hour (am/pm)' },
  { value: '24h', label: '24-hour' },
];

function statusOf(error: unknown): number | undefined {
  const s = (error as { status?: unknown } | null)?.status;
  return typeof s === 'number' ? s : undefined;
}

type Props = { onAuthLost: (message: string) => void; onSaved: (settings: DisplaySettings) => void };

export function SettingsPage({ onAuthLost, onSaved }: Props) {
  const [loaded, setLoaded] = useState<SystemSettings | null>(null);
  const [draft, setDraft] = useState<DisplaySettings | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [tick, setTick] = useState(0);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    setLoadError(false);
    getSystemSettings({ credentials: 'same-origin', signal: ctrl.signal })
      .then((data) => {
        if (ctrl.signal.aborted) return;
        setLoaded(data);
        setDraft({ timezone: data.timezone, dateFormat: data.dateFormat, timeFormat: data.timeFormat });
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        if (statusOf(err) === 401) onAuthLost('You were signed out. Please sign in again.');
        else setLoadError(true);
      });
    return () => ctrl.abort();
    // onAuthLost is stable enough for a single load per attempt.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick]);

  function change(patch: Partial<DisplaySettings>) {
    setNotice(null);
    setDraft((d) => (d ? { ...d, ...patch } : d));
  }

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!draft || saving) return;
    setSaving(true); setNotice(null);
    try {
      const data = await updateSystemSettings(draft, { headers: { 'X-Hablar-Intent': 'admin' }, credentials: 'same-origin' });
      setLoaded(data);
      onSaved({ timezone: data.timezone, dateFormat: data.dateFormat, timeFormat: data.timeFormat });
      setNotice({ ok: true, text: 'Settings saved.' });
    } catch (err) {
      if (statusOf(err) === 401) { onAuthLost('Your session ended. Please sign in again.'); return; }
      setNotice({ ok: false, text: 'Settings could not be saved. Please try again.' });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="aw-logs" aria-labelledby="aw-settings-heading">
      <div className="aw-logs-head">
        <div>
          <span className="section-kicker">System</span>
          <h1 id="aw-settings-heading">Settings</h1>
          <p className="aw-muted">How dates and times appear across the system.</p>
        </div>
      </div>
      {loadError ? (
        <div className="aw-state" role="alert">
          <p>We could not load settings.</p>
          <button type="button" className="aw-btn" onClick={() => setTick((t) => t + 1)}>Try again</button>
        </div>
      ) : !loaded || !draft ? (
        <p className="aw-muted" role="status">Loading settings…</p>
      ) : (
        <form className="aw-settings" onSubmit={save}>
          <div className="aw-settings-field">
            <label htmlFor="settings-timezone">Timezone</label>
            <ThemedSelect id="settings-timezone" value={draft.timezone} data-testid="select-timezone"
              options={loaded.timezones.map((zone) => ({ value: zone, label: zone.replace(/_/g, ' ') }))}
              onChange={(timezone) => change({ timezone })} />
          </div>
          <div className="aw-settings-field">
            <label htmlFor="settings-date-format">Date format</label>
            <ThemedSelect id="settings-date-format" value={draft.dateFormat} data-testid="select-date-format"
              options={DATE_FORMATS.map((f) => ({ value: f, label: f }))}
              onChange={(dateFormat) => change({ dateFormat })} />
          </div>
          <div className="aw-settings-field">
            <label htmlFor="settings-time-format">Time format</label>
            <ThemedSelect id="settings-time-format" value={draft.timeFormat} data-testid="select-time-format"
              options={TIME_FORMATS} onChange={(timeFormat) => change({ timeFormat })} />
          </div>
          <p className="aw-muted" data-testid="text-settings-preview">Preview: {formatDateTime(Date.now(), draft)}</p>
          {notice && <p className={`form-status ${notice.ok ? 'form-status--success' : 'form-status--error'}`} role={notice.ok ? 'status' : 'alert'}>{notice.text}</p>}
          <button type="submit" className="aw-btn aw-btn--primary" disabled={saving} data-testid="button-save-settings">{saving ? 'Saving…' : 'Save settings'}</button>
        </form>
      )}
    </section>
  );
}
