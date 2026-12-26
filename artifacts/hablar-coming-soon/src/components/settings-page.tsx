import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link, useLocation } from 'wouter';
import { getSystemSettings, updateSystemSettings, type SystemSettings } from '@workspace/api-client-react';
import { ThemedSelect } from '@/components/themed-select';
import { EmailSettingsForm, SmsSettingsForm } from '@/components/communication-settings';
import { TemplatesPage } from '@/components/templates-page';
import { notify } from '@/hooks/use-toast';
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

function GeneralSettings({ onAuthLost, onSaved }: Props) {
  const [loaded, setLoaded] = useState<SystemSettings | null>(null);
  const [draft, setDraft] = useState<DisplaySettings | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [tick, setTick] = useState(0);
  const [saving, setSaving] = useState(false);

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
    setDraft((d) => (d ? { ...d, ...patch } : d));
  }

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!draft || saving) return;
    setSaving(true);
    try {
      const data = await updateSystemSettings(draft, { headers: { 'X-Hablar-Intent': 'admin' }, credentials: 'same-origin' });
      setLoaded(data);
      onSaved({ timezone: data.timezone, dateFormat: data.dateFormat, timeFormat: data.timeFormat });
      notify('success', 'Settings saved.');
    } catch (err) {
      if (statusOf(err) === 401) { onAuthLost('Your session ended. Please sign in again.'); return; }
      notify('error', 'Settings could not be saved. Please try again.');
    } finally {
      setSaving(false);
    }
  }

  return loadError ? (
    <div className="aw-state" role="alert">
      <p>We could not load settings.</p>
      <button type="button" className="aw-btn" onClick={() => setTick((t) => t + 1)}>Try again</button>
    </div>
  ) : !loaded || !draft ? (
    <p className="aw-muted" role="status">Loading settings…</p>
  ) : (
    <form className="aw-settings-general" onSubmit={save}>
      <section className="aw-settings aw-settings-general-card" aria-labelledby="settings-display-heading">
        <h3 id="settings-display-heading">Display preferences</h3>
        <p className="aw-muted">Choose how dates and times appear across the system.</p>
        <div className="aw-settings-general-fields">
          <div className="aw-settings-field">
            <label htmlFor="settings-date-format">Date format</label>
            <ThemedSelect id="settings-date-format" value={draft.dateFormat} data-testid="select-date-format"
              options={DATE_FORMATS.map((f) => ({ value: f, label: f }))}
              onChange={(dateFormat) => change({ dateFormat })} />
          </div>
          <div className="aw-settings-field">
            <label htmlFor="settings-timezone">Timezone</label>
            <ThemedSelect id="settings-timezone" value={draft.timezone} data-testid="select-timezone"
              options={loaded.timezones.map((zone) => ({ value: zone, label: zone.replace(/_/g, ' ') }))}
              onChange={(timezone) => change({ timezone })} />
          </div>
          <div className="aw-settings-field">
            <label htmlFor="settings-time-format">Clock format</label>
            <ThemedSelect id="settings-time-format" value={draft.timeFormat} data-testid="select-time-format"
              options={TIME_FORMATS} onChange={(timeFormat) => change({ timeFormat })} />
          </div>
        </div>
      </section>
      <section className="aw-settings aw-settings-preview-card" aria-labelledby="settings-preview-heading">
        <h3 id="settings-preview-heading">Live preview</h3>
        <p className="aw-settings-preview-value" data-testid="text-settings-preview">{formatDateTime(Date.now(), draft)}</p>
        <p className="aw-muted">This preview updates as you change your display preferences.</p>
      </section>
      <button type="submit" className="aw-btn aw-btn--primary" disabled={saving} data-testid="button-save-settings">{saving ? 'Saving…' : 'Save settings'}</button>
    </form>
  );
}

const GENERAL_PATH = '/admin/settings';
const COMMUNICATION_PATH = '/admin/settings/communication';
const SMS_PATH = '/admin/settings/communication/sms';
const EMAIL_PATH = '/admin/settings/communication/email';
const TEMPLATES_PATH = '/admin/settings/templates';

function SettingsLink({ href, current, within, label, testId }: { href: string; current: boolean; within?: boolean; label: string; testId: string }) {
  return (
    <Link href={href} className={`aw-settings-nav-link${current ? ' is-active' : within ? ' is-within' : ''}`}
      aria-current={current ? 'page' : undefined} data-testid={testId}>
      {label}
    </Link>
  );
}

export function SettingsPage({ onAuthLost, onSaved }: Props) {
  const [location] = useLocation();
  const [search, setSearch] = useState('');
  const path = location.replace(/\/$/, '');
  const sms = path === SMS_PATH;
  const email = path === EMAIL_PATH;
  const communication = path === COMMUNICATION_PATH || sms || email;
  const templates = path === TEMPLATES_PATH;
  const general = path === GENERAL_PATH || !communication && !templates;
  const normalizedSearch = search.trim().toLocaleLowerCase();
  const matches = (label: string) => label.toLocaleLowerCase().includes(normalizedSearch);
  const showGeneral = !normalizedSearch || matches('General');
  const showTemplates = !normalizedSearch || matches('Templates');
  const showCommunication = !normalizedSearch || matches('Communication') || matches('Email') || matches('SMS');
  const showEmail = !normalizedSearch || matches('Communication') || matches('Email');
  const showSms = !normalizedSearch || matches('Communication') || matches('SMS');
  const hasResults = showGeneral || showCommunication || showTemplates;
  const content = useMemo(() => {
    if (templates) return { title: 'Templates', description: 'Manage the messages the app sends for each event.' };
    if (sms) return { title: 'SMS', description: 'Configure the SMS provider settings stored for future use.' };
    if (email) return { title: 'Email', description: 'Configure how the system sends email.' };
    if (communication) return { title: 'Communication', description: 'Manage the email and SMS connection settings.' };
    return { title: 'General', description: 'Set how dates and times appear across the system.' };
  }, [communication, email, sms, templates]);

  return (
    <section className="aw-logs" aria-labelledby="aw-settings-heading">
      <div className="aw-logs-head">
        <div>
          <span className="section-kicker">System</span>
          <h1 id="aw-settings-heading">Settings</h1>
          <p className="aw-muted">Manage system preferences and communication.</p>
        </div>
      </div>
      <div className="aw-settings-layout">
        <nav className="aw-settings-navigation" aria-label="Settings navigation">
          <label className="aw-settings-search-label" htmlFor="settings-navigation-search">Find a setting</label>
          <input id="settings-navigation-search" className="lm-input aw-settings-search" type="search" value={search}
            onChange={(event) => setSearch(event.target.value)} placeholder="Search settings" autoComplete="off"
            data-testid="input-settings-search" />
          <ul className="aw-settings-nav-list">
            {showGeneral && <li><SettingsLink href={GENERAL_PATH} current={general} label="General" testId="link-settings-general" /></li>}
            {showCommunication && <li>
              <SettingsLink href={COMMUNICATION_PATH} current={path === COMMUNICATION_PATH}
                within={sms || email} label="Communication" testId="link-settings-communication" />
              <ul className="aw-settings-nav-children">
                {showEmail && <li><SettingsLink href={EMAIL_PATH} current={email} label="Email" testId="link-settings-email" /></li>}
                {showSms && <li><SettingsLink href={SMS_PATH} current={sms} label="SMS" testId="link-settings-sms" /></li>}
              </ul>
            </li>}
            {showTemplates && <li><SettingsLink href={TEMPLATES_PATH} current={templates} label="Templates" testId="link-settings-templates" /></li>}
          </ul>
          {!hasResults && <p className="aw-settings-search-empty" role="status" data-testid="text-settings-search-empty">No settings match “{search.trim()}”.</p>}
        </nav>
        <section className="aw-settings-content" aria-labelledby="aw-settings-content-heading">
          <header className="aw-settings-content-head">
            <h2 id="aw-settings-content-heading">{content.title}</h2>
            <p className="aw-muted">{content.description}</p>
          </header>
          <div className="aw-settings-content-body">
            {templates ? <TemplatesPage onAuthLost={onAuthLost} />
              : sms ? <SmsSettingsForm onAuthLost={onAuthLost} />
              : email ? <EmailSettingsForm onAuthLost={onAuthLost} />
              : communication ? (
                <div className="aw-settings-communication-overview">
                  <p>Choose a communication setting to manage its connection details.</p>
                  <div>
                    <Link href={EMAIL_PATH} className="aw-settings-quick-link" data-testid="link-communication-email">
                      <strong>Email</strong><span className="aw-muted">SMTP connection and sender details</span>
                    </Link>
                    <Link href={SMS_PATH} className="aw-settings-quick-link" data-testid="link-communication-sms">
                      <strong>SMS</strong><span className="aw-muted">SMS provider details stored for later</span>
                    </Link>
                  </div>
                </div>
              ) : <GeneralSettings onAuthLost={onAuthLost} onSaved={onSaved} />}
          </div>
        </section>
      </div>
    </section>
  );
}
