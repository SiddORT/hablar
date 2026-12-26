import { useEffect, useState, type FormEvent, type InputHTMLAttributes } from 'react';
import {
  getEmailSettings, getSmsSettings, updateEmailSettings, updateSmsSettings,
  type EmailSettings, type SmsSettings,
} from '@workspace/api-client-react';
import { notify } from '@/hooks/use-toast';

type Props = { onAuthLost: (message: string) => void };

const WRITE = { headers: { 'X-Hablar-Intent': 'admin' }, credentials: 'same-origin' } as const;

function statusOf(error: unknown): number | undefined {
  const s = (error as { status?: unknown } | null)?.status;
  return typeof s === 'number' ? s : undefined;
}

/** Load one settings record and save it, reporting sign-out and failures. */
function useSettings<T>(load: (signal: AbortSignal) => Promise<T>, onLoaded: (data: T) => void, onAuthLost: Props['onAuthLost']) {
  const [data, setData] = useState<T | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [tick, setTick] = useState(0);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const ctrl = new AbortController();
    setLoadError(false);
    load(ctrl.signal)
      .then((next) => { if (!ctrl.signal.aborted) { setData(next); onLoaded(next); } })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        if (statusOf(err) === 401) onAuthLost('You were signed out. Please sign in again.');
        else setLoadError(true);
      });
    return () => ctrl.abort();
    // One load per attempt.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick]);

  async function save(write: () => Promise<T>, done: string) {
    if (saving) return;
    setSaving(true);
    try {
      const next = await write();
      setData(next);
      onLoaded(next);
      notify('success', done);
    } catch (err) {
      if (statusOf(err) === 401) { onAuthLost('Your session ended. Please sign in again.'); return; }
      const detail = (err as { data?: { detail?: unknown } } | null)?.data?.detail;
      notify('error', statusOf(err) === 422 && typeof detail === 'string' ? detail : 'Settings could not be saved. Please try again.');
    } finally {
      setSaving(false);
    }
  }

  return { data, loadError, saving, save, retry: () => setTick((t) => t + 1) };
}

function Field({ id, label, hint, ...input }: { id: string; label: string; hint?: string } & InputHTMLAttributes<HTMLInputElement>) {
  return (
    <div className="aw-settings-field">
      <label htmlFor={id}>{label}</label>
      <input id={id} className="lm-input" aria-describedby={hint ? `${id}-hint` : undefined} autoComplete="off" spellCheck={false} data-testid={`input-${id}`} {...input} />
      {hint && <span id={`${id}-hint`} className="aw-muted">{hint}</span>}
    </div>
  );
}

function LoadState({ failed, onRetry }: { failed: boolean; onRetry: () => void }) {
  return failed ? (
    <div className="aw-state" role="alert">
      <p>We could not load settings.</p>
      <button type="button" className="aw-btn" onClick={onRetry}>Try again</button>
    </div>
  ) : <p className="aw-muted" role="status">Loading settings…</p>;
}

const SOURCES: Record<EmailSettings['source'], string> = {
  saved: 'Email is using the settings saved here.',
  environment: 'Email is using the environment secrets. Saving here replaces all of them, including the administrator notification address.',
  none: 'No email is being sent: nothing is saved here and the environment secrets are missing or invalid.',
};

const NO_EMAIL = { host: '', port: '', username: '', password: '', fromAddress: '', adminAddress: '' };

export function EmailSettingsForm({ onAuthLost }: Props) {
  const [draft, setDraft] = useState(NO_EMAIL);
  const { data, loadError, saving, save, retry } = useSettings<EmailSettings>(
    (signal) => getEmailSettings({ credentials: 'same-origin', signal }),
    (next) => setDraft({
      host: next.host, port: next.port ? String(next.port) : '', username: next.username,
      password: '', fromAddress: next.fromAddress, adminAddress: next.adminAddress,
    }),
    onAuthLost,
  );
  if (!data) return <LoadState failed={loadError} onRetry={retry} />;

  const change = (key: keyof typeof NO_EMAIL) => (e: { target: { value: string } }) => setDraft((d) => ({ ...d, [key]: e.target.value }));
  const newHost = data.passwordSet && draft.host.trim().toLowerCase() !== data.host.toLowerCase();

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    void save(() => updateEmailSettings({ ...draft, port: Number(draft.port) }, WRITE), 'Email settings saved.');
  }

  return (
    <form className="aw-settings" onSubmit={submit}>
      <p className="aw-settings-note" data-testid="text-email-source">{SOURCES[data.source]}</p>
      <Field id="smtp-host" label="SMTP host" value={draft.host} onChange={change('host')} required maxLength={253} />
      <Field id="smtp-port" label="SMTP port" type="number" min={1} max={65535} step={1} value={draft.port} onChange={change('port')} required
        hint="465 uses TLS from the start; other ports use STARTTLS." />
      <Field id="smtp-username" label="Username" value={draft.username} onChange={change('username')} required maxLength={254} />
      <Field id="smtp-password" label="Password" type="password" autoComplete="new-password" value={draft.password} onChange={change('password')}
        required={!data.passwordSet || newHost} maxLength={1024}
        hint={!data.passwordSet ? undefined : newHost ? 'The host changed, so enter the password again.' : 'A password is saved. Leave blank to keep it.'} />
      <Field id="smtp-from" label="From address" type="email" value={draft.fromAddress} onChange={change('fromAddress')} required maxLength={254} />
      <Field id="smtp-admin" label="Administrator notification address (optional)" type="email" value={draft.adminAddress} onChange={change('adminAddress')} maxLength={254}
        hint="If blank, no administrator notices are sent." />
      <button type="submit" className="aw-btn aw-btn--primary" disabled={saving} data-testid="button-save-email">{saving ? 'Saving…' : 'Save email settings'}</button>
    </form>
  );
}

const NO_SMS = { providerName: '', apiUrl: '', apiKey: '', apiSecret: '', senderId: '' };

export function SmsSettingsForm({ onAuthLost }: Props) {
  const [draft, setDraft] = useState(NO_SMS);
  const { data, loadError, saving, save, retry } = useSettings<SmsSettings>(
    (signal) => getSmsSettings({ credentials: 'same-origin', signal }),
    (next) => setDraft({ providerName: next.providerName, apiUrl: next.apiUrl, apiKey: '', apiSecret: '', senderId: next.senderId }),
    onAuthLost,
  );
  if (!data) return <LoadState failed={loadError} onRetry={retry} />;

  const change = (key: keyof typeof NO_SMS) => (e: { target: { value: string } }) => setDraft((d) => ({ ...d, [key]: e.target.value }));

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    void save(() => updateSmsSettings(draft, WRITE), 'SMS settings saved.');
  }

  return (
    <form className="aw-settings" onSubmit={submit}>
      <p className="aw-settings-note">These settings are stored for later. The app does not send SMS yet.</p>
      <Field id="sms-provider" label="Provider name" value={draft.providerName} onChange={change('providerName')} required maxLength={100} />
      <Field id="sms-url" label="API URL" type="url" value={draft.apiUrl} onChange={change('apiUrl')} required maxLength={500}
        hint="Must start with https://" />
      <Field id="sms-key" label="API key" type="password" autoComplete="new-password" value={draft.apiKey} onChange={change('apiKey')}
        required={!data.apiKeySet} maxLength={1024} hint={data.apiKeySet ? 'A key is saved. Leave blank to keep it.' : undefined} />
      <Field id="sms-secret" label="API secret (optional)" type="password" autoComplete="new-password" value={draft.apiSecret} onChange={change('apiSecret')}
        maxLength={1024} hint={data.apiSecretSet ? 'A secret is saved. Leave blank to keep it.' : undefined} />
      <Field id="sms-sender" label="Sender ID" value={draft.senderId} onChange={change('senderId')} required maxLength={64} />
      <button type="submit" className="aw-btn aw-btn--primary" disabled={saving} data-testid="button-save-sms">{saving ? 'Saving…' : 'Save SMS settings'}</button>
    </form>
  );
}
