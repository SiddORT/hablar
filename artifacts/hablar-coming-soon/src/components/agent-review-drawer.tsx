import { useRef, useState, type FormEvent } from 'react';
import {
  addAgentVideoCall, finishAgentVideoCall, getAgentReview, setAgentQualification, type AgentReview,
} from '@workspace/api-client-react';
import { BadgeCheck, Ban, Check, ExternalLink } from 'lucide-react';
import { Rainbow } from '@/components/rainbow-text';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { notify } from '@/hooks/use-toast';
import { explain, READ, WRITE } from '@/components/training/admin-errors';
import { useLoad } from '@/components/training/use-load';
import '@/components/training/training.css';

const CALL_STATUS = { open: 'Waiting', done: 'Done', replaced: 'Replaced by a newer link' } as const;

/** The superadmin's optional video call with an agent and the listener qualification decision. */
export function AgentReviewDrawer({ agent, onClose, onChanged, onAuthLost, when }: {
  agent: { id: string; name: string; status: string };
  onClose: () => void;
  onChanged: () => void;
  onAuthLost: (message: string) => void;
  when: (value: string) => string;
}) {
  const detail = useLoad((signal) => getAgentReview(agent.id, { ...READ, signal }), [agent.id], onAuthLost);
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const saving = useRef(false);
  const review = detail.data;
  const open = review?.videoCalls.find((call) => call.status === 'open');

  async function run(write: () => Promise<AgentReview>, done: string, fallback: string) {
    if (saving.current) return false;
    saving.current = true; setBusy(true); setError(null);
    let saved = false;
    try {
      await write();
      saved = true;
      notify('success', done);
      detail.refresh();
      onChanged();
    } catch (err) {
      const message = await explain(err, fallback, onAuthLost);
      if (message) setError(message);
    }
    saving.current = false; setBusy(false);
    return saved;
  }

  const decide = (qualified: boolean) => run(() => setAgentQualification(agent.id, { qualified }, WRITE),
    `${agent.name} is marked ${qualified ? 'Qualified' : 'Not qualified'}.`, 'The decision could not be saved.');

  async function addCall(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!url.trim()) { setError('Paste a Zoom or Google Meet link.'); return; }
    if (await run(() => addAgentVideoCall(agent.id, { url: url.trim() }, WRITE), `${agent.name} can now see the link.`, 'The link could not be saved.')) setUrl('');
  }

  return (
    <Sheet open onOpenChange={(next) => { if (!next) onClose(); }}>
      <SheetContent side="right" className="aw-drawer aw-history-drawer" data-testid="drawer-agent-review">
        <SheetHeader className="aw-drawer-head">
          <SheetTitle className="aw-drawer-title"><Rainbow>{agent.name}</Rainbow></SheetTitle>
          <SheetDescription className="aw-muted">Listener qualification and video call</SheetDescription>
        </SheetHeader>
        <div className="aw-drawer-body">
          {detail.failed && <div className="aw-state" role="alert"><p>We could not load this agent’s record.</p>
            <button type="button" className="aw-btn" onClick={detail.refresh}>Try again</button></div>}
          {!review && !detail.failed && <p className="aw-muted" role="status">Loading…</p>}
          {error && <p className="form-status form-status--error" role="alert" data-testid="text-review-error">{error}</p>}
          {review && (
            <>
              <h3 className="tr-section-title"><Rainbow>Qualification</Rainbow></h3>
              <div className="tr-card tr-cards">
                <p className="tr-text" data-testid="text-qualification">
                  <strong>{review.qualification ?? 'Not decided'}</strong>
                  {review.eligible ? ' · Eligible to listen to calls'
                    : review.qualification === 'Qualified' ? ' · Not eligible while Inactive' : ' · Not eligible to listen to calls'}
                </p>
                <div className="aw-logs-actions">
                  <button type="button" className="aw-btn" disabled={busy || review.qualification === 'Qualified'} onClick={() => { void decide(true); }} data-testid="button-qualify">
                    <BadgeCheck size={14} aria-hidden="true" /> Mark Qualified
                  </button>
                  <button type="button" className="aw-btn" disabled={busy || review.qualification === 'Not qualified'} onClick={() => { void decide(false); }} data-testid="button-disqualify">
                    <Ban size={14} aria-hidden="true" /> Mark Not qualified
                  </button>
                </div>
              </div>
              {review.decisions.length > 0 && (
                <ol className="aw-events-list tr-cards" data-testid="list-qualification-history">
                  {review.decisions.map((decision) => (
                    <li className="aw-event" key={decision.id}>
                      <div className="aw-event-top"><strong>{decision.qualification}</strong><time dateTime={decision.decidedAt}>{when(decision.decidedAt)}</time></div>
                      <p className="aw-muted">By {decision.decidedBy ?? 'Superadmin'}</p>
                    </li>
                  ))}
                </ol>
              )}

              <h3 className="tr-section-title"><Rainbow>Video call (optional)</Rainbow></h3>
              <form className="tr-card tr-cards" onSubmit={addCall} noValidate>
                <label className="lm-label" htmlFor="tr-call-url">Zoom or Google Meet link</label>
                <input id="tr-call-url" className="lm-input" type="url" inputMode="url" value={url} maxLength={500}
                  placeholder="https://" onChange={(event) => setUrl(event.target.value)} data-testid="input-call-url" />
                <p className="aw-muted">
                  The agent sees the link in their portal. No email is sent.
                  {open ? ' Saving a new link replaces the one waiting.' : ''}
                  {agent.status !== 'Active' ? ' This agent is Inactive and cannot sign in to see it.' : ''}
                </p>
                <div><button type="submit" className="aw-btn aw-btn--primary" disabled={busy} data-testid="button-save-call">Save link</button></div>
              </form>
              <ul className="tr-cards">
                {review.videoCalls.map((call) => (
                  <li className="tr-card" key={call.id} data-testid={`card-call-${call.id}`}>
                    <div className="tr-card-head">
                      <strong>{CALL_STATUS[call.status]}</strong>
                      <span className="aw-muted">Added {when(call.addedAt)}{call.addedBy ? ` by ${call.addedBy}` : ''}</span>
                    </div>
                    <a href={call.url} target="_blank" rel="noopener noreferrer">{call.url} <ExternalLink size={13} aria-hidden="true" /></a>
                    {call.doneAt && <span className="aw-muted">Marked done {when(call.doneAt)}{call.doneBy ? ` by ${call.doneBy}` : ''}</span>}
                    {call.status === 'open' && (
                      <div>
                        <button type="button" className="aw-btn aw-btn--sm" disabled={busy} data-testid="button-call-done"
                          onClick={() => { void run(() => finishAgentVideoCall(agent.id, call.id, WRITE), 'Call marked as done.', 'The call could not be marked as done.'); }}>
                          <Check size={14} aria-hidden="true" /> Mark as done
                        </button>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
