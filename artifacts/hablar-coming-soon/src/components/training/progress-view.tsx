import { useCallback, useEffect, useRef, useState } from 'react';
import {
  getAgentTraining, getTrainingProgress, removeTrainingAssignment, resendTrainingEmail,
  type TrainingAgentMaterial, type TrainingAgentProgress, type TrainingHistoryEvent,
} from '@workspace/api-client-react';
import * as AlertPrimitive from '@radix-ui/react-alert-dialog';
import { GraduationCap, ListTree, Mail, Plus, Search, Trash2 } from 'lucide-react';
import { DialogHeading } from '@/components/admin-dialogs';
import { Rainbow } from '@/components/rainbow-text';
import { RowActions } from '@/components/row-actions';
import { TablePager } from '@/components/table-pager';
import { ThemedSelect } from '@/components/themed-select';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { notify } from '@/hooks/use-toast';
import { explain, READ, WRITE } from './admin-errors';
import type { AssignAgent } from './assign-dialog';
import { formatSeconds, STATUS_LABELS } from './format';
import { useLoad } from './use-load';

type When = (value: string | null | undefined) => string;
type Props = { onAuthLost: (message: string) => void; when: When };
const STATUSES = [
  { value: 'all', label: 'All statuses' }, { value: 'not_started', label: 'Not started' },
  { value: 'in_progress', label: 'In progress' }, { value: 'completed', label: 'Completed' },
] as const;
const EMAIL = { sent: 'Sent', failed: 'Failed', pending: 'Not confirmed' } as const;
const EVENTS: Record<TrainingHistoryEvent['event'], string> = {
  assigned: 'Assigned', removed: 'Assignment removed', opened: 'Opened', completed: 'Completed',
  email_sent: 'Email sent', email_failed: 'Email failed',
};

function Progress({ agent }: { agent: TrainingAgentProgress }) {
  return (
    <div className="tr-progress-cell">
      <span>{agent.completed} of {agent.total}</span>
      <span className="tr-bar" role="progressbar" aria-label={`Materials completed by ${agent.name}`} aria-valuemin={0}
        aria-valuemax={agent.total} aria-valuenow={agent.completed}>
        <i style={{ width: `${agent.total ? (agent.completed / agent.total) * 100 : 0}%` }} />
      </span>
    </div>
  );
}

function useResend(onAuthLost: Props['onAuthLost'], done: () => void) {
  const [sending, setSending] = useState<string | null>(null);
  const resend = async (agent: TrainingAgentProgress) => {
    if (sending) return;
    setSending(agent.agentId);
    try {
      const result = await resendTrainingEmail(agent.agentId, WRITE);
      notify(result.sent ? 'success' : 'error', `${agent.name}: ${result.message}`);
    } catch (err) {
      const message = await explain(err, 'The email could not be resent.', onAuthLost);
      if (message) notify('error', message);
    }
    setSending(null);
    done();
  };
  return { sending, resend };
}

const canEmail = (agent: TrainingAgentProgress) => agent.agentStatus === 'Active' && agent.total > 0;

function ProgressDrawer({ agentId, onClose, onChanged, onAssign, onAuthLost, when, version }: Props & {
  agentId: string; onClose: () => void; onChanged: () => void; onAssign: (agents: AssignAgent[]) => void; version: number;
}) {
  const [request, setRequest] = useState({ page: 1, pageSize: 10 });
  const detail = useLoad((signal) => getAgentTraining({ agentId, ...request }, { ...READ, signal }), [agentId, request, version], onAuthLost);
  const [removing, setRemoving] = useState<TrainingAgentMaterial | null>(null);
  const [busy, setBusy] = useState(false);
  const changed = () => { detail.refresh(); onChanged(); };
  const { sending, resend } = useResend(onAuthLost, changed);
  const data = detail.data;
  const agent = data?.agent;

  async function remove() {
    if (!removing || busy) return;
    setBusy(true);
    try {
      await removeTrainingAssignment(removing.assignmentId, WRITE);
      notify('success', `Removed ${removing.title}. Its history is kept.`);
    } catch (err) {
      const message = await explain(err, 'The assignment could not be removed.', onAuthLost);
      if (message) notify('error', message);
    }
    setBusy(false);
    setRemoving(null);
    changed();
  }

  return (
    <Sheet open onOpenChange={(open) => { if (!open) onClose(); }}>
      <SheetContent side="right" className="aw-drawer aw-history-drawer" data-testid="drawer-training-progress">
        <SheetHeader className="aw-drawer-head">
          <SheetTitle className="aw-drawer-title"><Rainbow>{agent?.name ?? 'Training progress'}</Rainbow></SheetTitle>
          <SheetDescription className="aw-muted">
            {agent ? `${agent.completed} of ${agent.total} completed · ${formatSeconds(agent.secondsSpent)} spent` : 'Materials and history'}
          </SheetDescription>
          {agent && (
            <div className="aw-logs-actions">
              <button type="button" className="aw-btn" disabled={agent.agentStatus !== 'Active'}
                onClick={() => onAssign([{ id: agent.agentId, name: agent.name }])}><Plus size={14} aria-hidden="true" /> Assign</button>
              <button type="button" className="aw-btn" disabled={!canEmail(agent) || !!sending} onClick={() => { void resend(agent); }}
                data-testid="button-resend-training-email"><Mail size={14} aria-hidden="true" /> {sending ? 'Sending…' : 'Resend email'}</button>
              {agent.agentStatus !== 'Active' && <span className="aw-muted">Inactive agents cannot sign in, so they cannot be assigned or emailed.</span>}
            </div>
          )}
          {agent?.emailStatus === 'failed' && <p className="form-status form-status--error" role="alert">{agent.emailMessage}</p>}
        </SheetHeader>
        <div className="aw-drawer-body">
          {detail.failed && <div className="aw-state" role="alert"><p>We could not load this agent’s training.</p>
            <button type="button" className="aw-btn" onClick={detail.refresh}>Try again</button></div>}
          {!data && !detail.failed && <p className="aw-muted" role="status">Loading training…</p>}
          {data && (
            <>
              <h3 className="tr-section-title"><Rainbow>Assigned materials</Rainbow></h3>
              {data.materials.length === 0 && <p className="aw-muted">Nothing is assigned now.</p>}
              <ul className="tr-cards">
                {data.materials.map((material) => (
                  <li className="tr-card" key={material.assignmentId} data-testid={`card-assignment-${material.assignmentId}`}>
                    <div className="tr-card-head">
                      <strong>{material.title}</strong>
                      <span className={`tr-status tr-status--${material.status}`}>{STATUS_LABELS[material.status]}</span>
                    </div>
                    {material.materialStatus === 'Inactive' && <span className="aw-muted">This material is now Inactive.</span>}
                    <dl>
                      {([
                        ['First opened', when(material.firstOpenedAt)], ['Last viewed', when(material.lastViewedAt)],
                        ['Time spent', formatSeconds(material.secondsSpent)],
                        ['Watched', material.selfConfirmed ? 'Self-confirmed, not measured' : `${material.percentWatched}%`],
                        ['Completed', when(material.completedAt)],
                      ] as const).map(([name, value]) => <div className="aw-field" key={name}><dt>{name}</dt><dd>{value}</dd></div>)}
                    </dl>
                    <div>
                      <button type="button" className="aw-btn aw-btn--sm aw-act aw-act--off" onClick={() => setRemoving(material)}
                        aria-label={`Remove ${material.title}`} data-testid={`button-remove-assignment-${material.assignmentId}`}>
                        <Trash2 size={14} aria-hidden="true" /> Remove
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
              <h3 className="tr-section-title"><Rainbow>History</Rainbow></h3>
              <ol className="aw-events-list" data-testid="list-training-history">
                {data.history.items.map((event) => (
                  <li className="aw-event" key={event.id}>
                    <div className="aw-event-top">
                      <strong>{EVENTS[event.event]}{event.title ? `: ${event.title}` : ''}</strong>
                      <time dateTime={event.at}>{when(event.at)}</time>
                    </div>
                    {event.event === 'opened' && <p className="aw-muted">Time spent: {formatSeconds(event.seconds ?? 0)}</p>}
                    {event.by && <p className="aw-muted">By {event.by}</p>}
                  </li>
                ))}
              </ol>
              <TablePager id="training-history" label="Training history pages" page={data.history.page} pageSize={request.pageSize} disabled={detail.loading}
                onPageSize={(pageSize) => setRequest({ page: 1, pageSize })}
                onPrevious={() => setRequest((r) => ({ ...r, page: data.history.page - 1 }))}
                onNext={() => setRequest((r) => ({ ...r, page: data.history.page + 1 }))}
                previousDisabled={detail.loading || data.history.page <= 1} nextDisabled={detail.loading || data.history.page >= data.history.totalPages} />
            </>
          )}
        </div>
        <AlertPrimitive.Root open={!!removing} onOpenChange={(open) => { if (!open && !busy) setRemoving(null); }}>
          <AlertPrimitive.Portal>
            <AlertPrimitive.Overlay className="lm-overlay" />
            <AlertPrimitive.Content className="lm-dialog" data-testid="dialog-remove-assignment">
              <DialogHeading alert icon={Trash2} tone="off" title="Remove assignment?">
                <strong className="lm-strong">{removing?.title}</strong> will leave this agent’s training. Its history stays.
              </DialogHeading>
              <div className="lm-dialog-actions">
                <AlertPrimitive.Cancel asChild><button type="button" className="aw-btn" disabled={busy}>Cancel</button></AlertPrimitive.Cancel>
                <button type="button" className="aw-btn aw-btn--primary" disabled={busy} onClick={() => { void remove(); }} data-testid="button-confirm-remove">
                  {busy ? 'Removing…' : 'Remove'}
                </button>
              </div>
            </AlertPrimitive.Content>
          </AlertPrimitive.Portal>
        </AlertPrimitive.Root>
      </SheetContent>
    </Sheet>
  );
}

export function ProgressView({ onAuthLost, when, version, onAssign }: Props & { version: number; onAssign: (agents: AssignAgent[]) => void }) {
  const [status, setStatus] = useState<typeof STATUSES[number]['value']>('all');
  const [draft, setDraft] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [selected, setSelected] = useState<string | null>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  const list = useLoad((signal) => getTrainingProgress({
    page, pageSize, ...(status !== 'all' ? { status } : {}), ...(search ? { search } : {}),
  }, { ...READ, signal }), [page, pageSize, status, search, version], onAuthLost);
  const { sending, resend } = useResend(onAuthLost, list.refresh);

  useEffect(() => {
    const timer = window.setTimeout(() => { if (draft.trim() !== search) { setSearch(draft.trim()); setPage(1); } }, 300);
    return () => window.clearTimeout(timer);
  }, [draft, search]);

  const show = useCallback((agentId: string, origin: HTMLElement) => { returnTo.current = origin; setSelected(agentId); }, []);
  const data = list.data;
  const items = data?.items ?? [];

  const startRow = ((data?.page ?? page) - 1) * (data?.pageSize ?? pageSize);

  return (
    <>
      <div className="lm-toolbar">
        <label className="visually-hidden" htmlFor="tr-status">Filter by status</label>
        <ThemedSelect id="tr-status" value={status} options={STATUSES} onChange={(value) => { setStatus(value); setPage(1); }} data-testid="select-training-status" />
        {data && <span className="aw-muted" data-testid="text-progress-total">{data.total} agent{data.total === 1 ? '' : 's'}</span>}
        <div className="im-search" role="search">
          <label htmlFor="tr-progress-search" className="visually-hidden">Search agents by name or email</label>
          <span className="im-search-field">
            <Search size={15} aria-hidden="true" />
            <input id="tr-progress-search" type="search" className="lm-input" placeholder="Search name or email"
              value={draft} maxLength={200} onChange={(event) => setDraft(event.target.value)} data-testid="input-search-progress" />
          </span>
        </div>
      </div>

      <div aria-busy={list.loading}>
        {list.loading && <span className="visually-hidden" role="status">Loading agent progress</span>}
        {list.failed && (
          <div className="aw-state" role="alert"><p>We could not load agent progress.</p>
            <button type="button" className="aw-btn" onClick={list.refresh}>Try again</button></div>
        )}
        {!list.loading && data && items.length === 0 && (
          <div className="aw-state" data-testid="text-progress-empty">
            <GraduationCap size={28} aria-hidden="true" />
            <p>{search || status !== 'all' ? 'No agents match these filters.' : 'No training has been assigned yet.'}</p>
          </div>
        )}
        {items.length > 0 && (
          <div className={`aw-table-wrap${list.loading ? ' lm-stale' : ''}`} role="region" aria-label="Agent progress table" tabIndex={0}>
            <table className="aw-table lm-table mt-table tr-agents">
              <colgroup><col className="mt-sr" /><col className="tr-col-agent" /><col className="tr-col-progress" /><col /><col /><col /><col /><col className="mt-action" /></colgroup>
              <thead><tr>
                <th scope="col" className="lm-sr">Sr. No.</th><th scope="col">Agent</th><th scope="col">Progress</th><th scope="col">Status</th><th scope="col">Time spent</th>
                <th scope="col">Last activity</th><th scope="col">Email</th><th scope="col" className="lm-act-h">Action</th>
              </tr></thead>
              <tbody>
                {items.map((agent, i) => (
                  <tr key={agent.agentId} data-testid={`row-progress-${agent.agentId}`}
                    onClick={(event) => {
                      // Controls in the row, and the menu portaled from it, keep their own action.
                      const target = event.target as HTMLElement;
                      if (event.currentTarget.contains(target) && !target.closest('button')) show(agent.agentId, event.currentTarget.querySelector('button')!);
                    }}>
                    <td className="lm-sr">{startRow + i + 1}</td>
                    <td className="lm-name">
                      <button type="button" className="tr-name" onClick={(event) => show(agent.agentId, event.currentTarget)}
                        data-testid={`button-progress-${agent.agentId}`}>{agent.name}</button>
                      <span className="aw-sub">{agent.email}</span>
                      {agent.agentStatus === 'Inactive' && <span className="aw-sub">Inactive agent</span>}
                    </td>
                    <td><Progress agent={agent} /></td>
                    <td><span className={`tr-status tr-status--${agent.status}`}>{STATUS_LABELS[agent.status]}</span></td>
                    <td>{formatSeconds(agent.secondsSpent)}</td>
                    <td>{when(agent.lastActivityAt)}</td>
                    <td>
                      {agent.emailStatus ? <span className={`tr-status tr-status--${agent.emailStatus}`}>{EMAIL[agent.emailStatus]}</span> : '—'}
                      {agent.emailMessage && <span className="aw-sub">{agent.emailMessage}</span>}
                    </td>
                    <td>
                      <RowActions disabled={list.loading || !!sending} menuLabel={`Actions for ${agent.name}`} menuTestId={`button-actions-progress-${agent.agentId}`}
                        actions={[
                          { id: 'view', tone: 'events', icon: ListTree, label: 'View progress', ariaLabel: `View progress of ${agent.name}`, testId: `button-view-progress-${agent.agentId}`, onSelect: (origin) => show(agent.agentId, origin) },
                          ...(agent.agentStatus === 'Active' ? [{ id: 'assign', tone: 'edit' as const, icon: Plus, label: 'Assign', ariaLabel: `Assign training to ${agent.name}`, testId: `button-assign-progress-${agent.agentId}`, onSelect: () => onAssign([{ id: agent.agentId, name: agent.name }]) }] : []),
                          ...(canEmail(agent) ? [{ id: 'email', tone: 'on' as const, icon: Mail, busy: sending === agent.agentId, label: sending === agent.agentId ? 'Sending…' : 'Resend email', ariaLabel: `Resend training email to ${agent.name}`, testId: `button-resend-progress-${agent.agentId}`, onSelect: () => { void resend(agent); } }] : []),
                        ]} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <TablePager id="progress" label="Agent progress pages" page={data?.page ?? page} pageSize={pageSize}
        onPageSize={(size) => { setPageSize(size); setPage(1); }}
        onPrevious={() => setPage((data?.page ?? page) - 1)} onNext={() => setPage((data?.page ?? page) + 1)}
        previousDisabled={list.loading || (data?.page ?? 1) <= 1} nextDisabled={list.loading || (data?.page ?? 1) >= (data?.totalPages ?? 1)} />

      {selected && <ProgressDrawer agentId={selected} version={version} onAuthLost={onAuthLost} when={when} onAssign={onAssign}
        onChanged={list.refresh} onClose={() => { setSelected(null); requestAnimationFrame(() => returnTo.current?.focus()); }} />}
    </>
  );
}
