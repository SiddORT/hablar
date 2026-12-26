import { useEffect, useRef, useState, type FormEvent } from 'react';
import * as Tabs from '@radix-ui/react-tabs';
import type { MessageTemplatePreview, MessageTemplateTestResult } from '@workspace/api-client-react';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { notify } from '@/hooks/use-toast';
import { Rainbow } from '@/components/rainbow-text';

export type TemplateDraft = { subject: string; html: string; text: string };

export type TemplatePreviewState = {
  /** The editor content the preview was made from. */
  from: TemplateDraft;
  /** The same content with sample values, as rendered by the API. */
  result: MessageTemplatePreview;
};

type Props = {
  preview: TemplatePreviewState | null;
  name: string;
  unsaved: boolean;
  /** Start on sample values, or with the test form open. */
  startWithSample?: boolean;
  startTesting?: boolean;
  onClose: () => void;
  onEdit: () => void;
  returnFocus: () => void;
  /** Resolves to null when the session ended. */
  onSendTest: (content: TemplateDraft, recipient: string) => Promise<MessageTemplateTestResult | null>;
};

const LOGO_SOURCE = 'cid:hablar-email-logo';
const VIEWS = [{ value: 'email', label: 'Email' }, { value: 'text', label: 'Plain text' }, { value: 'html', label: 'HTML' }];
const MODES = [{ sample: false, label: 'Tokens' }, { sample: true, label: 'Sample data' }];

const tokensIn = ({ subject, html, text }: TemplateDraft) =>
  [...new Set(Array.from(`${subject}\n${html}\n${text}`.matchAll(/\{\{\s*([A-Za-z0-9_]*)\s*\}\}/g), (m) => m[1]))];

/** The API inlines the logo in its rendered HTML. It is the data image the editor content does not have. */
const logoIn = ({ from, result }: TemplatePreviewState) =>
  result.html.match(/data:image\/png;base64,[A-Za-z0-9+/=]+/g)?.find((uri) => !from.html.includes(uri));

/**
 * Make a message safe to show: links lead nowhere and nothing outside the message loads.
 * The frame's empty sandbox separately blocks scripts, forms and navigation of this page.
 */
function inert(html: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  // Refreshes, SVG animations that set links, and templates that could hide links.
  doc.querySelectorAll('base, meta[http-equiv], template, animate, set').forEach((node) => node.remove());
  doc.querySelectorAll('*').forEach((node) => {
    const link = node.localName === 'a' && node.hasAttribute('href');
    node.removeAttribute('href');
    node.removeAttribute('xlink:href');
    if (link) node.setAttribute('data-link', '');
  });
  const policy = doc.createElement('meta');
  policy.httpEquiv = 'Content-Security-Policy';
  policy.content = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'";
  const style = doc.createElement('style');
  // Keeps links looking like links; the message's own styles still win.
  style.textContent = ':where(a[data-link]) { color: #0000ee; text-decoration: underline; }';
  doc.head.prepend(policy, style);
  return `<!doctype html>${doc.documentElement.outerHTML}`;
}

function DrawerContent({ preview, name, unsaved, startWithSample = false, startTesting = false, onEdit, onSendTest }: Omit<Props, 'preview' | 'onClose' | 'returnFocus'> & { preview: TemplatePreviewState }) {
  const [sample, setSample] = useState(startWithSample);
  const [testing, setTesting] = useState(startTesting);
  const [recipient, setRecipient] = useState('');
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<MessageTemplateTestResult | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const open = useRef(true);
  useEffect(() => { open.current = true; return () => { open.current = false; }; }, []);
  useEffect(() => { if (testing) input.current?.focus(); }, [testing]);

  const { from, result: rendered } = preview;
  const logo = logoIn(preview);
  const subject = sample ? rendered.subject : from.subject;
  const text = sample ? rendered.text : from.text;
  const source = sample ? (logo ? rendered.html.replaceAll(logo, LOGO_SOURCE) : rendered.html) : from.html;
  const message = sample ? rendered.html : (logo ? from.html.replaceAll(LOGO_SOURCE, logo) : from.html);
  const tokens = tokensIn(from);

  async function send(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (sending) return;
    setSending(true);
    setResult(null);
    const next = await onSendTest(from, recipient.trim());
    // A drawer closed while sending still reports what happened.
    if (!open.current) { if (next) notify(next.sent ? 'success' : 'error', next.message); return; }
    setResult(next);
    setSending(false);
  }

  const noHtml = <p className="aw-settings-note">No HTML version: this email is sent as plain text only.</p>;

  return (
    <>
      <SheetHeader className="aw-drawer-head aw-preview-head">
        <div className="aw-preview-title">
          <SheetTitle className="aw-drawer-title"><Rainbow>{name}</Rainbow></SheetTitle>
          <SheetDescription className="aw-muted" data-testid="text-preview-status">
            {unsaved ? 'Unsaved changes' : 'Saved'} · Event: {name}
          </SheetDescription>
        </div>
        <div className="aw-preview-actions">
          <button type="button" className="aw-btn aw-btn--primary" onClick={onEdit} data-testid="button-preview-edit">Edit</button>
          <button type="button" className="aw-btn" aria-expanded={testing} aria-controls="preview-test-form"
            onClick={() => setTesting((v) => !v)} data-testid="button-preview-send-test">Send test email</button>
        </div>
      </SheetHeader>

      <div className="aw-drawer-body aw-preview-body">
        <form id="preview-test-form" className="aw-preview-test" onSubmit={send} hidden={!testing}>
          <label htmlFor="preview-test-recipient">Send to</label>
          <div className="aw-preview-test-row">
            <input ref={input} id="preview-test-recipient" type="email" className="lm-input" value={recipient} required maxLength={254} autoComplete="email"
              onChange={(e) => { setRecipient(e.target.value); setResult(null); }} aria-describedby="preview-test-hint" data-testid="input-preview-recipient" />
            <button type="submit" className="aw-btn" disabled={sending} data-testid="button-preview-test-submit">{sending ? 'Sending…' : 'Send test'}</button>
          </div>
          <span id="preview-test-hint" className="aw-muted">{unsaved ? 'Sends what is in the editor, including unsaved changes, with sample data.' : 'Sends the saved template with sample data.'}</span>
          <p className={result ? `form-status form-status--${result.sent ? 'success' : 'error'}` : 'visually-hidden'} role="status" data-testid="text-preview-test-result">
            {result?.message}
          </p>
        </form>

        <Tabs.Root defaultValue="email" className="aw-preview-views">
          <div className="aw-preview-bar">
            <Tabs.List className="lm-seg" aria-label="Preview format">
              {VIEWS.map((v) => <Tabs.Trigger key={v.value} value={v.value} className="lm-seg-btn">{v.label}</Tabs.Trigger>)}
            </Tabs.List>
            <div className="lm-seg" role="group" aria-label="Placeholder values">
              {MODES.map((m) => (
                <button key={m.label} type="button" className={`lm-seg-btn${sample === m.sample ? ' is-on' : ''}`}
                  aria-pressed={sample === m.sample} onClick={() => setSample(m.sample)}>{m.label}</button>
              ))}
            </div>
          </div>
          <p className="aw-muted aw-preview-tokens" data-testid="text-preview-tokens">
            Tokens used: {tokens.length ? tokens.map((token) => <code key={token}>{`{{${token}}}`}</code>) : 'none'}
          </p>
          <div>
            <span className="lm-label">Subject</span>
            <p className="aw-preview-subject" data-testid="text-preview-subject">{subject}</p>
          </div>
          <Tabs.Content value="email" className="aw-preview-panel">
            {message.trim()
              ? <iframe className="aw-template-frame" title="Email preview" sandbox="" referrerPolicy="no-referrer" srcDoc={inert(message)} />
              : noHtml}
          </Tabs.Content>
          <Tabs.Content value="text" className="aw-preview-panel">
            <pre className="aw-template-text" data-testid="text-preview-plain">{text}</pre>
          </Tabs.Content>
          <Tabs.Content value="html" className="aw-preview-panel">
            {source.trim() ? <pre className="aw-template-text" data-testid="text-preview-html">{source}</pre> : noHtml}
          </Tabs.Content>
        </Tabs.Root>
      </div>

      {/* Focusable so Tab can leave the message frame and wrap to the top of the drawer. */}
      <p className="aw-muted aw-preview-foot" tabIndex={0}>
        This preview is approximate: inboxes may differ. External resources are blocked, links do nothing and previewing sends nothing.
      </p>
    </>
  );
}

export function TemplatePreviewDrawer({ preview, onClose, returnFocus, ...content }: Props) {
  return (
    <Sheet open={!!preview} onOpenChange={(open) => { if (!open) onClose(); }}>
      <SheetContent side="right" className="aw-drawer aw-preview-drawer" data-testid="drawer-template-preview"
        onCloseAutoFocus={(event) => { event.preventDefault(); returnFocus(); }}>
        {preview && <DrawerContent preview={preview} {...content} />}
      </SheetContent>
    </Sheet>
  );
}
