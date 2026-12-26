import { useEffect, useRef, useState, type FormEvent, type InputHTMLAttributes } from 'react';
import { useLocation } from 'wouter';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import * as TabsPrimitive from '@radix-ui/react-tabs';
import { Trash2, X } from 'lucide-react';
import * as AlertPrimitive from '@radix-ui/react-alert-dialog';
import {
  createEmailConfiguration, createSmsConfiguration, deleteEmailConfiguration, deleteSmsConfiguration,
  getEmailSettings, getSmsSettings,
  setDefaultEmailConfiguration, setDefaultSmsConfiguration, updateEmailConfiguration, updateSmsConfiguration,
  type EmailConfiguration, type EmailSettings, type EmailSettingsInput,
  type SmsConfiguration, type SmsSettings, type SmsSettingsInput,
} from '@workspace/api-client-react';
import { ThemedSelect } from '@/components/themed-select';
import { notify } from '@/hooks/use-toast';
import { Rainbow } from '@/components/rainbow-text';

type Props = { onAuthLost: (message: string) => void };
type Channel = 'email' | 'sms';

const WRITE = { headers: { 'X-Hablar-Intent': 'admin' }, credentials: 'same-origin' } as const;
const PATHS: Record<Channel, string> = {
  email: '/admin/settings/communication/email',
  sms: '/admin/settings/communication/sms',
};
const LABELS: Record<Channel, string> = { email: 'Email', sms: 'SMS' };
const SECURITY = [
  { value: 'starttls', label: 'STARTTLS' },
  { value: 'tls', label: 'SSL/TLS' },
] as const;

function statusOf(error: unknown): number | undefined {
  const s = (error as { status?: unknown } | null)?.status;
  return typeof s === 'number' ? s : undefined;
}

/** One channel's configurations: loading, reloading and writing, reporting sign-out and failures. */
function useChannel<T>(load: (signal: AbortSignal) => Promise<T>, onAuthLost: Props['onAuthLost']) {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(0);
  const loaded = useRef(false);

  useEffect(() => {
    const ctrl = new AbortController();
    setLoading(true);
    setFailed(false);
    load(ctrl.signal)
      .then((next) => {
        if (ctrl.signal.aborted) return;
        loaded.current = true;
        setData(next);
        setLoading(false);
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        setLoading(false);
        if (statusOf(err) === 401) onAuthLost('You were signed out. Please sign in again.');
        else if (loaded.current) notify('error', 'The latest settings could not be loaded. Please try again.');
        else setFailed(true);
      });
    return () => ctrl.abort();
    // One load per attempt.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick]);

  async function write(request: () => Promise<T>, done: string, failed = 'Settings could not be saved. Please try again.'): Promise<boolean> {
    if (busy) return false;
    setBusy(true);
    try {
      setData(await request());
      notify('success', done);
      return true;
    } catch (err) {
      const status = statusOf(err);
      if (status === 401) { onAuthLost('Your session ended. Please sign in again.'); return false; }
      const detail = (err as { data?: { detail?: unknown } } | null)?.data?.detail;
      notify('error', (status === 422 || status === 404) && typeof detail === 'string' ? detail : failed);
      return false;
    } finally {
      setBusy(false);
    }
  }

  return { data, loading, failed, busy, write, reload: () => setTick((t) => t + 1) };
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

/** The popup shared by both channels. Nothing is sent until Save is pressed. */
function ConfigurationDialog({ channel, editing, saving, onSubmit, onClose, onCloseFocus, children }: {
  channel: Channel; editing: boolean; saving: boolean;
  onSubmit: () => void; onClose: () => void; onCloseFocus: () => void; children: React.ReactNode;
}) {
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    onSubmit();
  }
  return (
    <DialogPrimitive.Root open onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="lm-overlay" />
        <DialogPrimitive.Content className="lm-dialog cm-dialog" data-testid="dialog-configuration"
          onCloseAutoFocus={(e) => { e.preventDefault(); onCloseFocus(); }}>
          <header className="cm-dialog-head">
            <span className="section-kicker">{LABELS[channel]}</span>
            <DialogPrimitive.Title className="lm-dialog-title"><Rainbow>{editing ? 'View / edit configuration' : 'Add configuration'}</Rainbow></DialogPrimitive.Title>
          </header>
          <DialogPrimitive.Description className="aw-muted lm-dialog-text">
            Encrypted settings. Saving does not connect or send.
          </DialogPrimitive.Description>
          <form onSubmit={submit}>
            <div className="cm-fields">{children}</div>
            <div className="lm-dialog-actions">
              <DialogPrimitive.Close asChild>
                <button type="button" className="aw-btn" disabled={saving} data-testid="button-cancel-configuration">Cancel</button>
              </DialogPrimitive.Close>
              <button type="submit" className="aw-btn aw-btn--primary" disabled={saving} data-testid="button-save-configuration">
                {saving ? 'Saving…' : editing ? 'Save changes' : 'Save'}
              </button>
            </div>
          </form>
          <DialogPrimitive.Close className="lm-close" aria-label="Close" disabled={saving}><X size={18} aria-hidden="true" /></DialogPrimitive.Close>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

type DialogProps<T> = {
  saved: T | null; saving: boolean; onClose: () => void; onCloseFocus: () => void;
};

function EmailDialog({ saved, saving, onSave, ...dialog }: DialogProps<EmailConfiguration> & { onSave: (input: EmailSettingsInput) => void }) {
  const [draft, setDraft] = useState({
    name: saved?.name ?? '', host: saved?.host ?? '', port: saved ? String(saved.port) : '',
    security: saved?.security ?? 'starttls' as EmailSettingsInput['security'], username: saved?.username ?? '',
    senderName: saved?.senderName ?? 'HABLAR', fromAddress: saved?.fromAddress ?? '',
    adminAddress: saved?.adminAddress ?? '', password: '',
  });
  const change = (key: keyof typeof draft) => (e: { target: { value: string } }) => setDraft((d) => ({ ...d, [key]: e.target.value }));
  const newHost = !!saved && draft.host.trim().toLowerCase() !== saved.host.toLowerCase();

  return (
    <ConfigurationDialog channel="email" editing={!!saved} saving={saving} {...dialog}
      onSubmit={() => onSave({ ...draft, port: Number(draft.port) })}>
      <div className="aw-settings-field cm-wide">
        <label htmlFor="smtp-type">Connection type</label>
        <ThemedSelect id="smtp-type" value="smtp" data-testid="select-smtp-type" options={[{ value: 'smtp', label: 'SMTP' }]} onChange={() => { /* SMTP is the only type */ }} />
      </div>
      <Field id="smtp-name" label="Configuration name" value={draft.name} onChange={change('name')} required maxLength={100} />
      <Field id="smtp-host" label="SMTP host" value={draft.host} onChange={change('host')} required maxLength={253} />
      <Field id="smtp-port" label="SMTP port" type="number" min={1} max={65535} step={1} value={draft.port} onChange={change('port')} required />
      <div className="aw-settings-field">
        <label htmlFor="smtp-security">TLS / security</label>
        <ThemedSelect id="smtp-security" value={draft.security} data-testid="select-smtp-security" options={SECURITY}
          onChange={(security) => setDraft((d) => ({ ...d, security }))} />
      </div>
      <Field id="smtp-username" label="SMTP username" value={draft.username} onChange={change('username')} required maxLength={254} />
      <Field id="smtp-sender-name" label="Sender / from name" value={draft.senderName} onChange={change('senderName')} required maxLength={100} />
      <Field id="smtp-from" label="Sender / from email" type="email" value={draft.fromAddress} onChange={change('fromAddress')} required maxLength={254} />
      <Field id="smtp-admin" label="Administrator notification address (optional)" type="email" value={draft.adminAddress} onChange={change('adminAddress')} maxLength={254}
        hint="If blank, no administrator notices are sent." />
      <div className="cm-secret cm-wide">
        <Field id="smtp-password" label={saved ? 'Replacement password' : 'Password'} type="password" autoComplete="new-password"
          value={draft.password} onChange={change('password')} required={!saved || newHost} maxLength={1024}
          hint={!saved ? 'Saved encrypted and never shown again.'
            : newHost ? 'The host changed, so enter the password again.'
              : 'Saved encrypted and never returned. Leave blank to keep the saved password.'} />
      </div>
    </ConfigurationDialog>
  );
}

function SmsDialog({ saved, saving, onSave, ...dialog }: DialogProps<SmsConfiguration> & { onSave: (input: SmsSettingsInput) => void }) {
  const [draft, setDraft] = useState({
    name: saved?.name ?? '', providerName: saved?.providerName ?? '', apiUrl: saved?.apiUrl ?? '',
    senderId: saved?.senderId ?? '', apiKey: '', apiSecret: '',
  });
  const change = (key: keyof typeof draft) => (e: { target: { value: string } }) => setDraft((d) => ({ ...d, [key]: e.target.value }));
  const newUrl = !!saved && draft.apiUrl.trim() !== saved.apiUrl;

  return (
    <ConfigurationDialog channel="sms" editing={!!saved} saving={saving} {...dialog} onSubmit={() => onSave(draft)}>
      <Field id="sms-name" label="Configuration name" value={draft.name} onChange={change('name')} required maxLength={100} />
      <Field id="sms-provider" label="Provider name" value={draft.providerName} onChange={change('providerName')} required maxLength={100} />
      <Field id="sms-url" label="API URL" type="url" value={draft.apiUrl} onChange={change('apiUrl')} required maxLength={500}
        hint="Must start with https://" />
      <Field id="sms-sender" label="Sender ID" value={draft.senderId} onChange={change('senderId')} required maxLength={64} />
      <div className="cm-secret cm-wide cm-fields">
        <Field id="sms-key" label={saved ? 'Replacement API key' : 'API key'} type="password" autoComplete="new-password" value={draft.apiKey} onChange={change('apiKey')}
          required={!saved || newUrl} maxLength={1024}
          hint={!saved ? undefined : newUrl ? 'The API address changed, so enter the key again.' : 'Leave blank to keep the saved key.'} />
        <Field id="sms-secret" label={saved?.apiSecretSet ? 'Replacement API secret' : 'API secret (optional)'} type="password" autoComplete="new-password"
          value={draft.apiSecret} onChange={change('apiSecret')} required={!!saved?.apiSecretSet && newUrl} maxLength={1024}
          hint={!saved?.apiSecretSet ? undefined : newUrl ? 'The API address changed, so enter the secret again.' : 'Leave blank to keep the saved secret.'} />
        <p className="aw-muted cm-wide">Credentials are saved encrypted and never returned.</p>
      </div>
    </ConfigurationDialog>
  );
}

type CardData = { id: number; isDefault: boolean; name: string; details: [string, string][] };

function Cards({ channel, items, disabled, onEdit, onDefault, onDelete }: {
  channel: Channel; items: CardData[]; disabled: boolean;
  onEdit: (id: number, opener: HTMLElement) => void; onDefault: (id: number) => Promise<boolean>;
  onDelete: (item: CardData, opener: HTMLElement) => void;
}) {
  const edits = useRef(new Map<number, HTMLButtonElement>());
  return (
    <ul className="cm-cards">
      {items.map((item) => (
        <li key={item.id} className={`cm-card${item.isDefault ? ' is-default' : ''}`} data-testid={`card-${channel}-${item.id}`}>
          <div className="cm-card-body">
            <div className="cm-badges">
              {item.isDefault && <span className="cm-badge cm-badge--default">Default</span>}
              <span className="cm-badge">{channel === 'email' ? 'SMTP' : 'SMS'}</span>
              <span className="cm-badge">Encrypted storage</span>
            </div>
            <h3><Rainbow>{item.name}</Rainbow></h3>
            <dl>
              {item.details.map(([term, value]) => <div key={term}><dt>{term}</dt><dd>{value}</dd></div>)}
            </dl>
            <p className="aw-muted">Credential saved. Connection status not checked.</p>
          </div>
          <div className={`cm-card-actions${item.isDefault ? '' : ' has-delete'}`}>
            <button type="button" ref={(el) => { if (el) edits.current.set(item.id, el); else edits.current.delete(item.id); }}
              disabled={disabled} onClick={(e) => onEdit(item.id, e.currentTarget)}
              aria-label={`Edit ${item.name}`} data-testid={`button-edit-${channel}-${item.id}`}>Edit</button>
            <button type="button" disabled={disabled || item.isDefault}
              // This button is disabled once it succeeds, so focus moves to Edit.
              onClick={() => { void onDefault(item.id).then((done) => { if (done) requestAnimationFrame(() => edits.current.get(item.id)?.focus()); }); }}
              aria-label={item.isDefault ? `${item.name} is the default` : `Set ${item.name} as default`}
              data-testid={`button-default-${channel}-${item.id}`}>{item.isDefault ? 'Default' : 'Set as default'}</button>
            {!item.isDefault && (
              <button type="button" className="is-destructive" disabled={disabled} onClick={(e) => onDelete(item, e.currentTarget)}
                aria-label={`Delete ${item.name}`} data-testid={`button-delete-${channel}-${item.id}`}>
                <Trash2 size={15} aria-hidden="true" /> Delete
              </button>
            )}
          </div>
        </li>
      ))}
    </ul>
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

function emailNote(source: EmailSettings['source']) {
  if (source === 'environment') return 'No configuration is saved, so email is using the environment secrets. The first one you add becomes the default and replaces all of them, including the administrator notification address.';
  if (source === 'none') return 'No email is being sent: nothing is saved here and the environment secrets are missing or invalid.';
  return 'All email is sent using the default configuration.';
}

export function CommunicationSettings({ channel, onAuthLost }: Props & { channel: Channel }) {
  const [, navigate] = useLocation();
  const email = useChannel<EmailSettings>((signal) => getEmailSettings({ credentials: 'same-origin', signal }), onAuthLost);
  const sms = useChannel<SmsSettings>((signal) => getSmsSettings({ credentials: 'same-origin', signal }), onAuthLost);
  // The configuration open in the popup; a null id adds a new one.
  const [open, setOpen] = useState<{ channel: Channel; id: number | null } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{ channel: Channel; id: number; name: string } | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const deleteOpener = useRef<HTMLElement | null>(null);
  const addButton = useRef<HTMLButtonElement | null>(null);
  const active = channel === 'email' ? email : sms;

  useEffect(() => { setOpen(null); setDeleteTarget(null); }, [channel]);

  function show(id: number | null, from: HTMLElement) {
    opener.current = from;
    setOpen({ channel, id });
  }
  const restoreFocus = () => { if (opener.current?.isConnected) opener.current.focus(); };
  const close = () => setOpen(null);
  function askDelete(item: CardData, from: HTMLElement) {
    deleteOpener.current = from;
    setDeleteTarget({ channel, id: item.id, name: item.name });
  }
  function closeDelete() {
    setDeleteTarget(null);
  }
  function deleteConfiguration() {
    if (!deleteTarget) return;
    const target = deleteTarget;
    const request = target.channel === 'email'
      ? email.write(() => deleteEmailConfiguration(target.id, WRITE), 'Email configuration deleted.', 'Email configuration could not be deleted. Please try again.')
      : sms.write(() => deleteSmsConfiguration(target.id, WRITE), 'SMS configuration deleted.', 'SMS configuration could not be deleted. Please try again.');
    void request.then((done) => {
      if (!done) return;
      setDeleteTarget(null);
      deleteOpener.current = null;
      requestAnimationFrame(() => addButton.current?.focus());
    });
  }

  function saveEmail(input: EmailSettingsInput) {
    const id = open?.id;
    void email.write(() => (id == null ? createEmailConfiguration(input, WRITE) : updateEmailConfiguration(id, input, WRITE)), 'Email configuration saved.')
      .then((done) => { if (done) close(); });
  }

  function saveSms(input: SmsSettingsInput) {
    const id = open?.id;
    void sms.write(() => (id == null ? createSmsConfiguration(input, WRITE) : updateSmsConfiguration(id, input, WRITE)), 'SMS configuration saved.')
      .then((done) => { if (done) close(); });
  }

  const emailCards: CardData[] = (email.data?.items ?? []).map((c) => ({
    id: c.id, isDefault: c.isDefault, name: c.name,
    details: [
      ['Host', `${c.host}:${c.port}`],
      ['Sender', `${c.senderName} <${c.fromAddress}>`],
    ],
  }));
  const smsCards: CardData[] = (sms.data?.items ?? []).map((c) => ({
    id: c.id, isDefault: c.isDefault, name: c.name,
    details: [['Provider', c.providerName], ['API address', c.apiUrl], ['Sender', c.senderId]],
  }));
  const deleteBusy = deleteTarget?.channel === 'email' ? email.busy : sms.busy;

  return (
    <>
      <header className="aw-settings-content-head cm-head">
        <div>
          <h2 id="aw-settings-content-heading"><Rainbow>Communication</Rainbow></h2>
          <p className="aw-muted">Encrypted sender configurations for Email and SMS.</p>
        </div>
        <div className="cm-head-actions">
          <button type="button" className="aw-btn" disabled={email.loading || sms.loading || email.busy || sms.busy}
            onClick={() => { email.reload(); sms.reload(); }} data-testid="button-load-latest">Load latest settings</button>
          <button ref={addButton} type="button" className="aw-btn aw-btn--primary" disabled={!active.data || active.loading || active.busy}
            onClick={(e) => show(null, e.currentTarget)} data-testid="button-add-configuration">Add configuration</button>
        </div>
      </header>

      <TabsPrimitive.Root className="cm-channels" value={channel} onValueChange={(next) => navigate(PATHS[next as Channel])}>
        <TabsPrimitive.List className="cm-tabs" aria-label="Communication channel">
          {(['email', 'sms'] as const).map((tab) => (
            <TabsPrimitive.Trigger key={tab} value={tab} className="cm-tab" data-testid={`tab-communication-${tab}`}>{LABELS[tab]}</TabsPrimitive.Trigger>
          ))}
        </TabsPrimitive.List>

        <TabsPrimitive.Content value="email" className="cm-panel">
          {!email.data ? <LoadState failed={email.failed} onRetry={email.reload} /> : (
            <>
              <p className="aw-settings-note" data-testid="text-email-source">{emailNote(email.data.source)}</p>
              <Cards channel="email" items={emailCards} disabled={email.loading || email.busy}
                onEdit={show}
                onDelete={askDelete}
                onDefault={(id) => email.write(() => setDefaultEmailConfiguration(id, WRITE), 'Default email configuration changed.')} />
            </>
          )}
        </TabsPrimitive.Content>

        <TabsPrimitive.Content value="sms" className="cm-panel">
          {!sms.data ? <LoadState failed={sms.failed} onRetry={sms.reload} /> : (
            <>
              <p className="aw-settings-note">
                {sms.data.items.length ? 'One configuration is the default.' : 'No SMS configuration is saved.'} These settings are stored for later. The app does not send SMS yet.
              </p>
              <Cards channel="sms" items={smsCards} disabled={sms.loading || sms.busy}
                onEdit={show}
                onDelete={askDelete}
                onDefault={(id) => sms.write(() => setDefaultSmsConfiguration(id, WRITE), 'Default SMS configuration changed.')} />
            </>
          )}
        </TabsPrimitive.Content>
      </TabsPrimitive.Root>

      {open?.channel === 'email' && (
        <EmailDialog saved={email.data?.items.find((c) => c.id === open.id) ?? null} saving={email.busy}
          onSave={saveEmail} onClose={close} onCloseFocus={restoreFocus} />
      )}
      {open?.channel === 'sms' && (
        <SmsDialog saved={sms.data?.items.find((c) => c.id === open.id) ?? null} saving={sms.busy}
          onSave={saveSms} onClose={close} onCloseFocus={restoreFocus} />
      )}
      <AlertPrimitive.Root open={!!deleteTarget} onOpenChange={(shown) => { if (!shown && !deleteBusy) closeDelete(); }}>
        <AlertPrimitive.Portal>
          <AlertPrimitive.Overlay className="lm-overlay" />
          <AlertPrimitive.Content className="lm-dialog" data-testid="dialog-delete-configuration"
            onCloseAutoFocus={(e) => {
              e.preventDefault();
              requestAnimationFrame(() => {
                const target = deleteOpener.current;
                if (target?.isConnected) target.focus();
                else addButton.current?.focus();
              });
            }}
            onEscapeKeyDown={(e) => { if (deleteBusy) e.preventDefault(); }}>
            <AlertPrimitive.Title className="lm-dialog-title"><Rainbow>Delete this configuration?</Rainbow></AlertPrimitive.Title>
            <AlertPrimitive.Description className="aw-muted lm-dialog-text">
              {deleteTarget?.name} and its saved credentials will be permanently removed. The default configuration cannot be deleted.
            </AlertPrimitive.Description>
            <div className="lm-dialog-actions">
              <AlertPrimitive.Cancel asChild>
                <button type="button" className="aw-btn" disabled={deleteBusy} data-testid="button-cancel-delete-configuration">Cancel</button>
              </AlertPrimitive.Cancel>
              <button type="button" className="aw-btn aw-btn--primary is-destructive" disabled={deleteBusy} onClick={deleteConfiguration}
                data-testid="button-confirm-delete-configuration">
                {deleteBusy ? 'Deleting…' : 'Delete configuration'}
              </button>
            </div>
          </AlertPrimitive.Content>
        </AlertPrimitive.Portal>
      </AlertPrimitive.Root>
    </>
  );
}
