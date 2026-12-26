import { useEffect, useRef, useState, type FormEvent } from 'react';
import * as AlertPrimitive from '@radix-ui/react-alert-dialog';
import { RotateCcw } from 'lucide-react';
import {
  getMessageTemplate, getMessageTemplates, previewMessageTemplate, restoreMessageTemplate,
  saveMessageTemplate, sendTestMessageTemplate, setMessageTemplateActive,
  type MessageTemplate, type MessageTemplateSummary,
  type TemplateChannel, type TemplateEvent,
} from '@workspace/api-client-react';
import { DialogHeading } from '@/components/admin-dialogs';
import { TemplatePreviewDrawer, type TemplateDraft as Draft, type TemplatePreviewState } from '@/components/template-preview-drawer';
import { ThemedSelect } from '@/components/themed-select';
import { notify } from '@/hooks/use-toast';

type Props = { onAuthLost: (message: string) => void };

const WRITE = { headers: { 'X-Hablar-Intent': 'admin' }, credentials: 'same-origin' } as const;
const CHANNEL_NAMES: Record<TemplateChannel, string> = { email: 'Email', sms: 'SMS' };
const AUDIENCES = ['all', 'Admin', 'Agents', 'Callers'].map((value) => ({ value, label: value === 'all' ? 'All audiences' : value }));
const CHANNELS = [{ value: 'all', label: 'All channels' }, { value: 'email', label: 'Email' }, { value: 'sms', label: 'SMS' }];
const EMPTY: Record<string, string> = {
  Callers: 'There are no caller templates, because the app has no caller events yet.',
};

type Filters = { audience: string; channel: string; event: string };
const keyOf = (item: { event: string; channel: string }) => `${item.event}.${item.channel}`;
const matches = (item: MessageTemplateSummary, f: Filters) =>
  (f.audience === 'all' || item.audience === f.audience)
  && (f.channel === 'all' || item.channel === f.channel)
  && (f.event === 'all' || item.event === f.event);
const draftOf = ({ subject, html, text }: MessageTemplate): Draft => ({ subject, html, text });
const same = (a: Draft, b: Draft) => a.subject === b.subject && a.html === b.html && a.text === b.text;

function statusOf(error: unknown): number | undefined {
  const s = (error as { status?: unknown } | null)?.status;
  return typeof s === 'number' ? s : undefined;
}

/** Report a failed request, using the API's own explanation when it has one. */
function report(error: unknown, fallback: string, onAuthLost: Props['onAuthLost']) {
  const status = statusOf(error);
  if (status === 401) { onAuthLost('Your session ended. Please sign in again.'); return; }
  notify('error', explain(error, fallback));
}

function explain(error: unknown, fallback: string): string {
  const status = statusOf(error);
  const detail = (error as { data?: { detail?: unknown } } | null)?.data?.detail;
  return (status === 422 || status === 429) && typeof detail === 'string' ? detail : fallback;
}

function LoadState({ failed, what, onRetry }: { failed: boolean; what: string; onRetry: () => void }) {
  return failed ? (
    <div className="aw-state" role="alert">
      <p>We could not load {what}.</p>
      <button type="button" className="aw-btn" onClick={onRetry}>Try again</button>
    </div>
  ) : <p className="aw-muted" role="status">Loading {what}…</p>;
}

/** Load once per attempt, reporting sign-out and failures. */
function useLoad<T>(load: (signal: AbortSignal) => Promise<T>, onAuthLost: Props['onAuthLost']) {
  const [data, setData] = useState<T | null>(null);
  const [failed, setFailed] = useState(false);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const ctrl = new AbortController();
    setFailed(false);
    load(ctrl.signal)
      .then((next) => { if (!ctrl.signal.aborted) setData(next); })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        if (statusOf(err) === 401) onAuthLost('You were signed out. Please sign in again.');
        else setFailed(true);
      });
    return () => ctrl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick]);
  return { data, setData, failed, retry: () => setTick((t) => t + 1) };
}

type EditorProps = Props & {
  event: TemplateEvent;
  channel: TemplateChannel;
  onChanged: (template: MessageTemplate) => void;
  onDirty: (dirty: boolean) => void;
};

function TemplateEditor({ event, channel, onAuthLost, onChanged, onDirty }: EditorProps) {
  const [draft, setDraft] = useState<Draft>({ subject: '', html: '', text: '' });
  const { data, setData, failed, retry } = useLoad<MessageTemplate>(
    (signal) => getMessageTemplate(event, channel, { credentials: 'same-origin', signal })
      .then((next) => { if (!signal.aborted) setDraft(draftOf(next)); return next; }),
    onAuthLost,
  );
  const [busy, setBusy] = useState<'' | 'save' | 'toggle' | 'preview' | 'restore' | 'test'>('');
  const [preview, setPreview] = useState<TemplatePreviewState | null>(null);
  const [recipient, setRecipient] = useState('');
  const [testResult, setTestResult] = useState<{ sent: boolean; message: string } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const restoreButton = useRef<HTMLButtonElement>(null);
  const previewButton = useRef<HTMLButtonElement>(null);
  const subjectInput = useRef<HTMLInputElement>(null);
  const editing = useRef(false);
  const loaded = !!data;
  const dirty = !!data && !same(draft, draftOf(data));

  useEffect(() => { if (loaded) heading.current?.focus(); }, [loaded]);
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);

  if (!data) return <LoadState failed={failed} what="this template" onRetry={retry} />;
  const email = channel === 'email';
  const writing = busy === 'save' || busy === 'restore';

  async function run(kind: Exclude<typeof busy, ''>, action: () => Promise<void>, fallback: string) {
    if (busy) return;
    setBusy(kind);
    try { await action(); } catch (err) { report(err, fallback, onAuthLost); } finally { setBusy(''); }
  }

  function applied(next: MessageTemplate) { setData(next); onChanged(next); }

  function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    void run('save', async () => {
      const next = await saveMessageTemplate(event, channel, draft, WRITE);
      applied(next);
      setDraft(draftOf(next));
      notify('success', 'Template saved.');
    }, 'The template could not be saved. Please try again.');
  }

  const toggle = () => run('toggle', async () => {
    // Only the toggle changes: unsaved wording stays in the editor.
    const next = await setMessageTemplateActive(event, channel, { active: !data.active }, WRITE);
    applied(next);
    notify('success', next.active ? 'Template turned on.' : 'Template turned off.');
  }, 'The template could not be changed. Please try again.');

  const restore = () => run('restore', async () => {
    const next = await restoreMessageTemplate(event, channel, WRITE);
    applied(next);
    setDraft(draftOf(next));
    setPreview(null);
    setConfirming(false);
    notify('success', 'Default wording restored.');
  }, 'The default could not be restored. Please try again.');

  const showPreview = () => run('preview', async () => {
    const from = draft;
    editing.current = false;
    setPreview({ result: await previewMessageTemplate(event, channel, from, WRITE), from });
  }, 'The preview could not be shown. Please try again.');

  function sendTest(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setTestResult(null);
    void run('test', async () => {
      setTestResult(await sendTestMessageTemplate(event, { ...draft, recipient: recipient.trim() }, WRITE));
    }, 'The test email could not be sent. Please try again.');
  }

  async function sendFromPreview(content: Draft, to: string) {
    try {
      return await sendTestMessageTemplate(event, { ...content, recipient: to }, WRITE);
    } catch (err) {
      if (statusOf(err) === 401) { report(err, '', onAuthLost); return null; }
      return { sent: false, message: explain(err, 'The test email could not be sent. Please try again.') };
    }
  }

  const change = (key: keyof Draft) => (e: { target: { value: string } }) => {
    setDraft((d) => ({ ...d, [key]: e.target.value }));
    setTestResult(null);
  };

  return (
    <div className="aw-template-editor" data-testid="panel-template-editor">
      <div className="aw-settings aw-template-card">
        <h2 ref={heading} tabIndex={-1}>{data.name} · {CHANNEL_NAMES[channel]}</h2>
        <p className="aw-muted">Sent to: {data.recipient}</p>
        <div className="aw-template-toggle">
          <button type="button" role="switch" aria-checked={data.active} className="aw-switch" disabled={!!busy}
            onClick={toggle} aria-describedby="template-active-hint" data-testid="switch-template-active">
            <span className="aw-switch-track" aria-hidden="true" /> {data.active ? 'Active' : 'Inactive'}
          </button>
          <span id="template-active-hint" className="aw-muted">
            {email ? 'When inactive, this email is not sent. Signups and registrations are still saved.'
              : 'SMS is not sent yet, whether this is active or not.'}
          </span>
        </div>
        {!email && <p className="aw-settings-note" data-testid="text-sms-not-sent"><strong>SMS is not sent yet.</strong> This wording is stored for later.</p>}

        <form className="aw-template-form" onSubmit={save}>
          {email && (
            <div className="aw-settings-field">
              <label htmlFor="template-subject">Subject</label>
              <input ref={subjectInput} id="template-subject" className="lm-input" value={draft.subject} onChange={change('subject')} readOnly={writing}
                required maxLength={200} data-testid="input-template-subject" />
            </div>
          )}
          {email && (
            <div className="aw-settings-field">
              <label htmlFor="template-html">HTML version</label>
              <textarea id="template-html" className="lm-input aw-template-code" rows={14} value={draft.html} onChange={change('html')}
                readOnly={writing} maxLength={50000} spellCheck={false} aria-describedby="template-html-hint" data-testid="input-template-html" />
              <span id="template-html-hint" className="aw-muted">Leave empty to send plain text only. Keep <code>cid:hablar-email-logo</code> as an image source to include the logo.</span>
            </div>
          )}
          <div className="aw-settings-field">
            <label htmlFor="template-text">{email ? 'Plain text version' : 'Message'}</label>
            <textarea id="template-text" className="lm-input" rows={email ? 8 : 4} value={draft.text} onChange={change('text')}
              readOnly={writing} required maxLength={email ? 10000 : 1000} aria-describedby={email ? undefined : 'template-count'}
              data-testid="input-template-text" />
            {!email && <span id="template-count" className="aw-muted" data-testid="text-template-count">{draft.text.length} of 1000 characters as written</span>}
          </div>
          <div className="aw-template-placeholders">
            <strong>Placeholders you can use</strong>
            <ul>
              {data.placeholders.map((p) => <li key={p.name}><code>{`{{${p.name}}}`}</code> {p.description}</li>)}
            </ul>
          </div>
          {dirty && <p className="aw-settings-note" role="status">You have unsaved changes.</p>}
          <div className="aw-template-actions">
            <button type="submit" className="aw-btn aw-btn--primary" disabled={!!busy} data-testid="button-save-template">{busy === 'save' ? 'Saving…' : 'Save template'}</button>
            <button ref={previewButton} type="button" className="aw-btn" disabled={!!busy} onClick={showPreview} data-testid="button-preview-template">{busy === 'preview' ? 'Preparing…' : 'Preview'}</button>
            <button ref={restoreButton} type="button" className="aw-btn" disabled={!!busy || (!data.customized && !dirty)}
              onClick={() => setConfirming(true)} data-testid="button-restore-template">Restore default</button>
          </div>
        </form>
      </div>

      {!email && preview && (
        <section className="aw-settings aw-template-card" aria-labelledby="template-preview-heading" data-testid="panel-template-preview">
          <h3 id="template-preview-heading">Preview with sample data</h3>
          {!same(preview.from, draft) && <p className="aw-settings-note" role="status">Edited since this preview. Select Preview again.</p>}
          <h4>Message</h4>
          <pre className="aw-template-text" tabIndex={0}>{preview.result.text}</pre>
          <p className="aw-muted" data-testid="text-preview-count">{preview.result.characters} characters</p>
        </section>
      )}

      {email && (
        <TemplatePreviewDrawer preview={preview} name={data.name}
          unsaved={!!preview && !same(preview.from, draftOf(data))}
          onClose={() => setPreview(null)}
          onEdit={() => { editing.current = true; setPreview(null); }}
          returnFocus={() => {
            const target = editing.current ? subjectInput.current : previewButton.current;
            (target && !target.matches(':disabled') ? target : heading.current)?.focus();
          }}
          onSendTest={sendFromPreview} />
      )}

      {email && (
        <form className="aw-settings aw-template-card" onSubmit={sendTest} aria-labelledby="template-test-heading">
          <h3 id="template-test-heading">Send a test email</h3>
          <div className="aw-settings-field">
            <label htmlFor="template-test-recipient">Send to</label>
            <input id="template-test-recipient" type="email" className="lm-input" value={recipient} required maxLength={254} autoComplete="email"
              onChange={(e) => { setRecipient(e.target.value); setTestResult(null); }} aria-describedby="template-test-hint" data-testid="input-test-recipient" />
            <span id="template-test-hint" className="aw-muted">Sends what is in the editor, including unsaved changes, with sample data.</span>
          </div>
          <button type="submit" className="aw-btn" disabled={!!busy} data-testid="button-send-test">{busy === 'test' ? 'Sending…' : 'Send test'}</button>
          <p className={testResult ? `form-status form-status--${testResult.sent ? 'success' : 'error'}` : 'visually-hidden'} role="status" data-testid="text-test-result">
            {testResult?.message}
          </p>
        </form>
      )}

      <AlertPrimitive.Root open={confirming} onOpenChange={(open) => { if (!open && busy !== 'restore') setConfirming(false); }}>
        <AlertPrimitive.Portal>
          <AlertPrimitive.Overlay className="lm-overlay" />
          <AlertPrimitive.Content className="lm-dialog" data-testid="dialog-restore-template"
            onCloseAutoFocus={(e) => {
              e.preventDefault();
              (restoreButton.current?.disabled ? heading.current : restoreButton.current)?.focus();
            }}>
            <DialogHeading alert icon={RotateCcw} tone="off" title="Restore default wording?">
              Your wording for <strong className="lm-strong">{data.name} ({CHANNEL_NAMES[channel]})</strong> will be replaced. Active or inactive stays as it is.
            </DialogHeading>
            <div className="lm-dialog-actions">
              <AlertPrimitive.Cancel asChild>
                <button type="button" className="aw-btn" disabled={busy === 'restore'}>Cancel</button>
              </AlertPrimitive.Cancel>
              <button type="button" className="aw-btn aw-btn--primary" disabled={!!busy} onClick={restore} data-testid="button-confirm-restore">
                {busy === 'restore' ? 'Restoring…' : 'Restore'}
              </button>
            </div>
          </AlertPrimitive.Content>
        </AlertPrimitive.Portal>
      </AlertPrimitive.Root>
    </div>
  );
}

export function TemplatesPage({ onAuthLost }: Props) {
  const { data, setData, failed, retry } = useLoad(
    (signal) => getMessageTemplates({ credentials: 'same-origin', signal }).then((list) => list.items),
    onAuthLost,
  );
  const [filters, setFilters] = useState<Filters>({ audience: 'all', channel: 'all', event: 'all' });
  const [selected, setSelected] = useState<MessageTemplateSummary | null>(null);
  const dirty = useRef(false);
  const setDirty = useRef((value: boolean) => { dirty.current = value; }).current;

  if (!data) return <LoadState failed={failed} what="templates" onRetry={retry} />;

  const shown = data.filter((item) => matches(item, filters));
  const events = [{ value: 'all', label: 'All events' },
    ...data.filter((item) => item.channel === 'email').map((item) => ({ value: item.event as string, label: item.name }))];
  const mayLeave = () => !dirty.current || window.confirm('Discard your unsaved changes to this template?');

  function open(next: MessageTemplateSummary | null) {
    dirty.current = false;
    setSelected(next);
  }

  function filter(patch: Partial<Filters>) {
    const next = { ...filters, ...patch };
    // The editor closes if its template is filtered out of the list.
    if (selected && !matches(selected, next)) {
      if (!mayLeave()) return;
      open(null);
    }
    setFilters(next);
  }

  function changed(template: MessageTemplate) {
    setData((items) => items && items.map((item) => (keyOf(item) === keyOf(template) ? template : item)));
  }

  return (
    <div className="aw-templates">
      <p className="aw-settings-note">SMS templates can be prepared here, but <strong>the app does not send SMS yet</strong>.</p>
      <div className="aw-template-filters">
        <div className="aw-settings-field">
          <label htmlFor="template-audience">Audience</label>
          <ThemedSelect id="template-audience" value={filters.audience} options={AUDIENCES} onChange={(audience) => filter({ audience })} data-testid="select-template-audience" />
        </div>
        <div className="aw-settings-field">
          <label htmlFor="template-channel">Channel</label>
          <ThemedSelect id="template-channel" value={filters.channel} options={CHANNELS} onChange={(channel) => filter({ channel })} data-testid="select-template-channel" />
        </div>
        <div className="aw-settings-field">
          <label htmlFor="template-event">Event</label>
          <ThemedSelect id="template-event" value={filters.event} options={events} onChange={(event) => filter({ event })} data-testid="select-template-event" />
        </div>
      </div>

      {shown.length === 0 ? (
        <div className="aw-state" role="status" data-testid="text-templates-empty">
          <p>{EMPTY[filters.audience] ?? 'No templates match these filters.'}</p>
        </div>
      ) : (
        <ul className="aw-template-list" aria-label="Templates">
          {shown.map((item) => (
            <li key={keyOf(item)}>
              <button type="button" className="aw-template-item" aria-current={selected && keyOf(selected) === keyOf(item) ? 'true' : undefined}
                onClick={() => { if ((!selected || keyOf(selected) !== keyOf(item)) && mayLeave()) open(item); }}
                data-testid={`button-template-${item.event}-${item.channel}`}>
                <span className="aw-template-name">{item.name}</span>
                <span className="aw-muted">{CHANNEL_NAMES[item.channel]} · {item.audience ?? item.recipient}</span>
                <span className="aw-template-tags">
                  <span className={`aw-pill${item.active ? ' aw-pill--live' : ''}`}>{item.active ? 'Active' : 'Inactive'}</span>
                  {item.customized && <span className="aw-pill">Edited</span>}
                  {item.channel === 'sms' && <span className="aw-pill">Not sent yet</span>}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {selected && (
        <TemplateEditor key={keyOf(selected)} event={selected.event} channel={selected.channel}
          onAuthLost={onAuthLost} onChanged={changed} onDirty={setDirty} />
      )}
    </div>
  );
}
