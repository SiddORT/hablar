import { useEffect, useRef, useState } from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { assignTraining, getAgents, getTrainingMaterials, type TrainingMaterial } from '@workspace/api-client-react';
import { GraduationCap, X } from 'lucide-react';
import { DialogHeading } from '@/components/admin-dialogs';
import { notify } from '@/hooks/use-toast';
import { explain, READ, WRITE } from './admin-errors';
import { kindLabel } from './format';
import './training.css';

export type AssignAgent = { id: string; name: string };
export const WHY_ACTIVE = 'Only Active agents can be assigned, because Inactive agents cannot sign in.';
const LIMIT = 100;

type Props = {
  /** Agents already chosen, or an empty list to choose them here. Null keeps the dialog closed. */
  agents: AssignAgent[] | null;
  onClose: () => void;
  onAssigned: () => void;
  onAuthLost: (message: string) => void;
};

export function AssignDialog({ agents, onClose, onAssigned, onAuthLost }: Props) {
  return (
    <DialogPrimitive.Root open={agents !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="lm-overlay" />
        <DialogPrimitive.Content className="lm-dialog tr-material-dialog" data-testid="dialog-assign-training">
          {agents !== null && <AssignForm agents={agents} onClose={onClose} onAssigned={onAssigned} onAuthLost={onAuthLost} />}
          <DialogPrimitive.Close className="lm-close" aria-label="Close"><X size={18} aria-hidden="true" /></DialogPrimitive.Close>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

function AssignForm({ agents, onClose, onAssigned, onAuthLost }: Omit<Props, 'agents'> & { agents: AssignAgent[] }) {
  const choosing = agents.length === 0;
  const [materials, setMaterials] = useState<TrainingMaterial[] | null>(null);
  const [search, setSearch] = useState('');
  const [found, setFound] = useState<{ items: AssignAgent[]; total: number } | null>(null);
  const [people, setPeople] = useState<AssignAgent[]>(agents);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<string[] | null>(null);
  const busy = useRef(false);

  useEffect(() => {
    let current = true;
    (async () => {
      const all: TrainingMaterial[] = [];
      for (let page = 1; ; page += 1) {
        const data = await getTrainingMaterials({ status: 'Active', page, pageSize: LIMIT }, READ);
        all.push(...data.items);
        if (page >= data.totalPages) break;
      }
      if (current) setMaterials(all);
    })().catch(async (err) => {
      const message = await explain(err, 'We could not load the training materials.', onAuthLost);
      if (current && message) setError(message);
    });
    return () => { current = false; };
  }, [onAuthLost]);

  useEffect(() => {
    if (!choosing) return;
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => {
      getAgents({ status: 'Active', pageSize: LIMIT, ...(search.trim() ? { search: search.trim() } : {}) }, { ...READ, signal: ctrl.signal })
        .then((data) => setFound({ items: data.items.map(({ id, name }) => ({ id, name })), total: data.total }))
        .catch(async (err) => {
          if (ctrl.signal.aborted) return;
          const message = await explain(err, 'We could not load agents.', onAuthLost);
          if (message) setError(message);
        });
    }, 250);
    return () => { window.clearTimeout(timer); ctrl.abort(); };
  }, [choosing, search, onAuthLost]);

  async function submit() {
    if (busy.current) return;
    if (!people.length) { setError('Choose at least one agent.'); return; }
    if (people.length > LIMIT) { setError(`Assign at most ${LIMIT} agents at a time.`); return; }
    if (!chosen.size) { setError('Choose at least one material.'); return; }
    if (chosen.size > LIMIT) { setError(`Assign at most ${LIMIT} materials at a time.`); return; }
    busy.current = true; setSaving(true); setError(null);
    try {
      const response = await assignTraining({ agentIds: people.map((agent) => agent.id), materialIds: [...chosen] }, WRITE);
      const names = new Map(people.map((agent) => [agent.id, agent.name]));
      const problems = response.results.filter((result) => result.sent === false)
        .map((result) => `${names.get(result.agentId)}: assigned, but the email was not sent. ${result.message}`);
      const added = response.results.filter((result) => result.assigned > 0).length;
      onAssigned();
      if (problems.length) setResults(problems);
      else {
        notify('success', added
          ? `Training assigned and emailed to ${added} agent${added === 1 ? '' : 's'}.`
          : 'Those materials were already assigned. No email was sent.');
        onClose();
      }
    } catch (err) {
      const message = await explain(err, 'The training could not be assigned.', onAuthLost);
      if (message) setError(message);
    } finally {
      busy.current = false; setSaving(false);
    }
  }

  const toggle = (id: string) => setChosen((current) => {
    const next = new Set(current);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  return (
    <>
      <DialogHeading icon={GraduationCap} tone="add" title="Assign training">
        {choosing ? 'Choose agents and materials.' : agents.length === 1 ? `Choose materials for ${agents[0].name}.` : `Choose materials for ${agents.length} agents.`}
        {' '}Each agent gets one email. Materials they already have are not added again.
      </DialogHeading>
      {results ? (
        <div className="lm-form">
          <ul role="alert" data-testid="list-assign-problems">{results.map((line) => <li key={line}>{line}</li>)}</ul>
          <p className="aw-muted">The assignments are saved. You can resend the email from the Training page.</p>
          <div className="lm-dialog-actions"><button type="button" className="aw-btn aw-btn--primary" onClick={onClose}>Done</button></div>
        </div>
      ) : (
        <div className="lm-form">
          {choosing && (
            <>
              <label className="lm-label" htmlFor="tr-agent-search">Agents ({people.length} chosen)</label>
              <input id="tr-agent-search" type="search" className="lm-input" placeholder="Search Active agents" value={search}
                maxLength={200} onChange={(event) => setSearch(event.target.value)} data-testid="input-assign-agent-search" />
              <p className="aw-muted">{WHY_ACTIVE}</p>
              <ul className="tr-assign-list" aria-label="Active agents">
                {found?.items.map((agent) => (
                  <li key={agent.id}>
                    <label className="aw-choice">
                      <input type="checkbox" checked={people.some((item) => item.id === agent.id)} data-testid={`checkbox-assign-agent-${agent.id}`}
                        onChange={(event) => setPeople((current) => event.target.checked
                          ? [...current, agent] : current.filter((item) => item.id !== agent.id))} />
                      <span>{agent.name}</span>
                    </label>
                  </li>
                ))}
              </ul>
              {found && found.items.length === 0 && <p className="aw-muted" role="status">No Active agents match.</p>}
              {found && found.total > found.items.length && <p className="aw-muted">Showing {found.items.length} of {found.total}. Search to find others.</p>}
            </>
          )}
          <span className="lm-label">Materials ({chosen.size} chosen)</span>
          {!materials && !error && <p className="aw-muted" role="status">Loading materials…</p>}
          {materials?.length === 0 && <p className="aw-muted" role="status">There are no Active materials yet. Add one on the Training page.</p>}
          <ul className="tr-assign-list" aria-label="Active materials">
            {materials?.map((material) => (
              <li key={material.id}>
                <label className="aw-choice">
                  <input type="checkbox" checked={chosen.has(material.id)} onChange={() => toggle(material.id)}
                    data-testid={`checkbox-assign-material-${material.id}`} />
                  <span>{material.title}<small>{kindLabel(material)}</small></span>
                </label>
              </li>
            ))}
          </ul>
          {error && <p className="form-status form-status--error" role="alert" data-testid="text-assign-error">{error}</p>}
          <div className="lm-dialog-actions">
            <DialogPrimitive.Close asChild><button type="button" className="aw-btn" disabled={saving}>Cancel</button></DialogPrimitive.Close>
            <button type="button" className="aw-btn aw-btn--primary" disabled={saving || !materials?.length}
              onClick={() => { void submit(); }} data-testid="button-confirm-assign">
              {saving ? 'Assigning…' : 'Assign and email'}
            </button>
          </div>
        </div>
      )}
    </>
  );
}
