import { useEffect, useRef, useState } from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import {
  assignAgentTest, createAgentTest, getAgents, getAgentTest, getAgentTests, updateAgentTest,
  type AgentTestQuestion, type AgentTestSummary,
} from '@workspace/api-client-react';
import { ClipboardCheck, Pencil, Plus, Search, Trash2, UserPlus, X } from 'lucide-react';
import { DialogHeading } from '@/components/admin-dialogs';
import { AuditCell } from '@/components/audit-cell';
import { RowActions } from '@/components/row-actions';
import { TablePager } from '@/components/table-pager';
import { notify } from '@/hooks/use-toast';
import { explain, READ, WRITE } from './admin-errors';
import { WHY_ACTIVE, type AssignAgent } from './assign-dialog';
import { useLoad } from './use-load';

type When = (value: string | null | undefined) => string;
type AuthLost = (message: string) => void;
/** 'new', the id of a test being edited, or null while closed. */
export type EditingTest = string | null;

type Draft = {
  key: number; kind: 'objective' | 'subjective'; prompt: string; marks: string;
  choices: { key: number; text: string }[]; correct: number | null; reference: string;
};
const MAX_QUESTIONS = 200;
let nextKey = 0;
const choice = (text = '') => ({ key: ++nextKey, text });
const blank = (kind: Draft['kind']): Draft => ({
  key: ++nextKey, kind, prompt: '', marks: '1', choices: [choice(), choice()], correct: null, reference: '',
});
const draftOf = (question: AgentTestQuestion): Draft => {
  const choices = (question.choices ?? []).map((text) => choice(text));
  return {
    key: ++nextKey, kind: question.kind, prompt: question.prompt, marks: String(question.marks),
    choices: choices.length ? choices : [choice(), choice()],
    correct: question.correctChoice == null ? null : choices[question.correctChoice].key,
    reference: question.referenceAnswer ?? '',
  };
};

/** The questions to send, or the first thing that still needs filling in. */
function checked(drafts: Draft[]): AgentTestQuestion[] | string {
  const questions: AgentTestQuestion[] = [];
  for (const [index, draft] of drafts.entries()) {
    const at = `Question ${index + 1}:`;
    const marks = Number(draft.marks);
    if (!draft.prompt.trim()) return `${at} enter the question.`;
    if (!Number.isInteger(marks) || marks < 1 || marks > 1000) return `${at} marks must be a whole number from 1 to 1,000.`;
    if (draft.kind === 'subjective') {
      questions.push({ kind: draft.kind, prompt: draft.prompt, marks, referenceAnswer: draft.reference });
      continue;
    }
    if (draft.choices.some((item) => !item.text.trim())) return `${at} fill in or remove the empty choice.`;
    const correct = draft.choices.findIndex((item) => item.key === draft.correct);
    if (correct < 0) return `${at} mark the correct answer.`;
    questions.push({ kind: draft.kind, prompt: draft.prompt, marks, choices: draft.choices.map((item) => item.text), correctChoice: correct });
  }
  return questions;
}

function TestEditor({ id, onClose, onSaved, onAuthLost }: {
  id: string; onClose: () => void; onSaved: () => void; onAuthLost: AuthLost;
}) {
  const [title, setTitle] = useState('');
  const [questions, setQuestions] = useState<Draft[] | null>(id === 'new' ? [] : null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);

  useEffect(() => {
    if (id === 'new') return;
    let current = true;
    getAgentTest(id, READ)
      .then((test) => { if (current) { setTitle(test.title); setQuestions(test.questions.map(draftOf)); } })
      .catch(async (err) => {
        const message = await explain(err, 'We could not load this test.', onAuthLost);
        if (current && message) setError(message);
      });
    return () => { current = false; };
  }, [id, onAuthLost]);

  const change = (key: number, values: Partial<Draft>) =>
    setQuestions((current) => current && current.map((item) => item.key === key ? { ...item, ...values } : item));

  async function save() {
    if (busy.current || !questions) return;
    if (!title.trim()) { setError('Enter a title for the test.'); return; }
    const result = checked(questions);
    if (typeof result === 'string') { setError(result); return; }
    busy.current = true; setSaving(true); setError(null);
    try {
      const input = { title: title.trim(), questions: result };
      if (id === 'new') await createAgentTest(input, WRITE);
      else await updateAgentTest(id, input, WRITE);
      notify('success', `Saved ${input.title}.`);
      onSaved();
    } catch (err) {
      const message = await explain(err, 'The test could not be saved.', onAuthLost);
      if (message) setError(message);
    } finally {
      busy.current = false; setSaving(false);
    }
  }

  const total = questions?.reduce((sum, item) => sum + (Number(item.marks) || 0), 0) ?? 0;

  return (
    <div className="lm-form">
      {!questions && !error && <p className="aw-muted" role="status">Loading the test…</p>}
      {questions && (
        <>
          <label className="lm-label" htmlFor="tr-test-title">Title</label>
          <input id="tr-test-title" className="lm-input" value={title} maxLength={150} onChange={(event) => setTitle(event.target.value)} data-testid="input-test-title" />
          <p className="aw-muted" data-testid="text-test-totals">{questions.length} question{questions.length === 1 ? '' : 's'} · {total} mark{total === 1 ? '' : 's'}</p>
          <ol className="tr-cards">
            {questions.map((question, index) => (
              <li className="tr-card" key={question.key} data-testid={`card-question-${index + 1}`}>
                <div className="tr-card-head">
                  <strong>Question {index + 1} · {question.kind === 'objective' ? 'Objective' : 'Subjective'}</strong>
                  <button type="button" className="aw-btn aw-btn--sm aw-act aw-act--off" aria-label={`Remove question ${index + 1}`}
                    onClick={() => setQuestions(questions.filter((item) => item.key !== question.key))} data-testid={`button-remove-question-${index + 1}`}>
                    <Trash2 size={14} aria-hidden="true" /> Remove
                  </button>
                </div>
                <label className="lm-label" htmlFor={`tr-prompt-${question.key}`}>Question</label>
                <textarea id={`tr-prompt-${question.key}`} className="lm-input" value={question.prompt} maxLength={2000}
                  onChange={(event) => change(question.key, { prompt: event.target.value })} data-testid={`input-question-${index + 1}`} />
                <label className="lm-label" htmlFor={`tr-marks-${question.key}`}>Marks</label>
                <input id={`tr-marks-${question.key}`} className="lm-input tr-marks" type="number" inputMode="numeric" min={1} max={1000} step={1} value={question.marks}
                  onChange={(event) => change(question.key, { marks: event.target.value })} data-testid={`input-marks-${index + 1}`} />
                {question.kind === 'objective' ? (
                  <fieldset className="tr-choices">
                    <legend className="lm-label">Choices — select the correct one</legend>
                    {question.choices.map((item, at) => (
                      <div className="tr-choice-row" key={item.key}>
                        <input type="radio" name={`tr-correct-${question.key}`} checked={question.correct === item.key}
                          aria-label={`Choice ${at + 1} of question ${index + 1} is correct`}
                          onChange={() => change(question.key, { correct: item.key })} data-testid={`radio-correct-${index + 1}-${at + 1}`} />
                        <input className="lm-input" value={item.text} maxLength={500} aria-label={`Choice ${at + 1} of question ${index + 1}`}
                          onChange={(event) => change(question.key, { choices: question.choices.map((other) => other.key === item.key ? { ...other, text: event.target.value } : other) })}
                          data-testid={`input-choice-${index + 1}-${at + 1}`} />
                        <button type="button" className="aw-btn aw-btn--sm" disabled={question.choices.length <= 2} aria-label={`Remove choice ${at + 1} of question ${index + 1}`}
                          onClick={() => change(question.key, { choices: question.choices.filter((other) => other.key !== item.key), correct: question.correct === item.key ? null : question.correct })}>
                          <X size={14} aria-hidden="true" />
                        </button>
                      </div>
                    ))}
                    {question.choices.length < 10 && (
                      <button type="button" className="aw-btn aw-btn--sm" onClick={() => change(question.key, { choices: [...question.choices, choice()] })}
                        data-testid={`button-add-choice-${index + 1}`}><Plus size={14} aria-hidden="true" /> Add choice</button>
                    )}
                  </fieldset>
                ) : (
                  <>
                    <label className="lm-label" htmlFor={`tr-reference-${question.key}`}>Reference answer (optional)</label>
                    <textarea id={`tr-reference-${question.key}`} className="lm-input" value={question.reference} maxLength={4000}
                      onChange={(event) => change(question.key, { reference: event.target.value })} data-testid={`input-reference-${index + 1}`} />
                  </>
                )}
              </li>
            ))}
          </ol>
          <div className="aw-logs-actions">
            <button type="button" className="aw-btn" disabled={questions.length >= MAX_QUESTIONS} onClick={() => setQuestions([...questions, blank('objective')])}
              data-testid="button-add-objective"><Plus size={14} aria-hidden="true" /> Objective question</button>
            <button type="button" className="aw-btn" disabled={questions.length >= MAX_QUESTIONS} onClick={() => setQuestions([...questions, blank('subjective')])}
              data-testid="button-add-subjective"><Plus size={14} aria-hidden="true" /> Subjective question</button>
          </div>
          {id !== 'new' && <p className="aw-muted">Changes apply to new assignments only. Tests already assigned keep their questions.</p>}
        </>
      )}
      {error && <p className="form-status form-status--error" role="alert" data-testid="text-test-error">{error}</p>}
      <div className="lm-dialog-actions">
        <button type="button" className="aw-btn" disabled={saving} onClick={onClose}>Cancel</button>
        <button type="button" className="aw-btn aw-btn--primary" disabled={saving || !questions} onClick={() => { void save(); }} data-testid="button-save-test">
          {saving ? 'Saving…' : 'Save test'}
        </button>
      </div>
    </div>
  );
}

function AssignTest({ test, onClose, onAssigned, onAuthLost }: {
  test: AgentTestSummary; onClose: () => void; onAssigned: () => void; onAuthLost: AuthLost;
}) {
  const [search, setSearch] = useState('');
  const [found, setFound] = useState<{ items: AssignAgent[]; total: number } | null>(null);
  const [people, setPeople] = useState<AssignAgent[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<string[] | null>(null);
  const busy = useRef(false);

  useEffect(() => {
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => {
      getAgents({ status: 'Active', pageSize: 100, ...(search.trim() ? { search: search.trim() } : {}) }, { ...READ, signal: ctrl.signal })
        .then((data) => setFound({ items: data.items.map(({ id, name }) => ({ id, name })), total: data.total }))
        .catch(async (err) => {
          if (ctrl.signal.aborted) return;
          const message = await explain(err, 'We could not load agents.', onAuthLost);
          if (message) setError(message);
        });
    }, 250);
    return () => { window.clearTimeout(timer); ctrl.abort(); };
  }, [search, onAuthLost]);

  async function submit() {
    if (busy.current) return;
    if (!people.length) { setError('Choose at least one agent.'); return; }
    if (people.length > 100) { setError('Assign at most 100 agents at a time.'); return; }
    busy.current = true; setSaving(true); setError(null);
    try {
      const response = await assignAgentTest({ testId: test.id, agentIds: people.map((agent) => agent.id) }, WRITE);
      const names = new Map(people.map((agent) => [agent.id, agent.name]));
      const skipped = response.results.filter((result) => !result.assigned).map((result) => `${names.get(result.agentId)}: ${result.message}`);
      const added = response.results.length - skipped.length;
      onAssigned();
      if (skipped.length) setResults([`Assigned to ${added} agent${added === 1 ? '' : 's'}.`, ...skipped]);
      else { notify('success', `${test.title} assigned to ${added} agent${added === 1 ? '' : 's'}.`); onClose(); }
    } catch (err) {
      const message = await explain(err, 'The test could not be assigned.', onAuthLost);
      if (message) setError(message);
    } finally {
      busy.current = false; setSaving(false);
    }
  }

  if (results) {
    return (
      <div className="lm-form">
        <ul role="status" data-testid="list-test-assign-results">{results.map((line) => <li key={line}>{line}</li>)}</ul>
        <div className="lm-dialog-actions"><button type="button" className="aw-btn aw-btn--primary" onClick={onClose}>Done</button></div>
      </div>
    );
  }
  return (
    <div className="lm-form">
      <label className="lm-label" htmlFor="tr-test-agent-search">Agents ({people.length} chosen)</label>
      <input id="tr-test-agent-search" type="search" className="lm-input" placeholder="Search Active agents" value={search}
        maxLength={200} onChange={(event) => setSearch(event.target.value)} data-testid="input-test-agent-search" />
      <p className="aw-muted">{WHY_ACTIVE}</p>
      <ul className="tr-assign-list" aria-label="Active agents">
        {found?.items.map((agent) => (
          <li key={agent.id}>
            <label className="aw-choice">
              <input type="checkbox" checked={people.some((item) => item.id === agent.id)} data-testid={`checkbox-test-agent-${agent.id}`}
                onChange={(event) => setPeople((current) => event.target.checked ? [...current, agent] : current.filter((item) => item.id !== agent.id))} />
              <span>{agent.name}</span>
            </label>
          </li>
        ))}
      </ul>
      {found && found.items.length === 0 && <p className="aw-muted" role="status">No Active agents match.</p>}
      {found && found.total > found.items.length && <p className="aw-muted">Showing {found.items.length} of {found.total}. Search to find others.</p>}
      {error && <p className="form-status form-status--error" role="alert">{error}</p>}
      <div className="lm-dialog-actions">
        <button type="button" className="aw-btn" disabled={saving} onClick={onClose}>Cancel</button>
        <button type="button" className="aw-btn aw-btn--primary" disabled={saving} onClick={() => { void submit(); }} data-testid="button-confirm-assign-test">
          {saving ? 'Assigning…' : 'Assign test'}
        </button>
      </div>
    </div>
  );
}

export function TestsView({ onAuthLost, when, version, editing, onEdit }: {
  onAuthLost: AuthLost; when: When; version: number; editing: EditingTest; onEdit: (id: EditingTest) => void;
}) {
  const [draft, setDraft] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [assigning, setAssigning] = useState<AgentTestSummary | null>(null);
  const list = useLoad((signal) => getAgentTests({ page, pageSize, ...(search ? { search } : {}) }, { ...READ, signal }),
    [page, pageSize, search, version], onAuthLost);

  useEffect(() => {
    const timer = window.setTimeout(() => { if (draft.trim() !== search) { setSearch(draft.trim()); setPage(1); } }, 300);
    return () => window.clearTimeout(timer);
  }, [draft, search]);

  const data = list.data;
  const items = data?.items ?? [];
  const start = data ? (data.page - 1) * data.pageSize : 0;

  return (
    <>
      <div className="lm-toolbar">
        {data && <span className="aw-muted" data-testid="text-test-total">{data.total} test{data.total === 1 ? '' : 's'}</span>}
        <div className="im-search" role="search">
          <label htmlFor="tr-test-search" className="visually-hidden">Search tests by title</label>
          <span className="im-search-field">
            <Search size={15} aria-hidden="true" />
            <input id="tr-test-search" type="search" className="lm-input" placeholder="Search title" value={draft} maxLength={200}
              onChange={(event) => setDraft(event.target.value)} data-testid="input-search-tests" />
          </span>
        </div>
      </div>

      <div aria-busy={list.loading}>
        {list.failed && <div className="aw-state" role="alert"><p>We could not load the tests.</p>
          <button type="button" className="aw-btn" onClick={list.refresh}>Try again</button></div>}
        {!list.loading && data && items.length === 0 && (
          <div className="aw-state" data-testid="text-tests-empty">
            <ClipboardCheck size={28} aria-hidden="true" />
            <p>{search ? 'No tests match your search.' : 'No tests have been created yet.'}</p>
          </div>
        )}
        {items.length > 0 && (
          <div className={`aw-table-wrap${list.loading ? ' lm-stale' : ''}`} role="region" aria-label="Tests table" tabIndex={0}>
            <table className="aw-table lm-table mt-table tr-tests">
              <colgroup><col className="mt-sr" /><col className="tr-col-title" /><col className="tr-col-count" /><col className="tr-col-count" /><col className="mt-audit" /><col className="mt-audit" /><col className="mt-action" /></colgroup>
              <thead><tr>
                <th scope="col">Sr. No.</th><th scope="col">Title</th><th scope="col">Questions</th><th scope="col">Total marks</th>
                <th scope="col" className="aw-audit-h">Created details</th><th scope="col" className="aw-audit-h">Updated details</th>
                <th scope="col" className="lm-act-h">Action</th>
              </tr></thead>
              <tbody>
                {items.map((test, index) => (
                  <tr key={test.id} data-testid={`row-test-${test.id}`}>
                    <td className="lm-sr">{start + index + 1}</td>
                    <td className="lm-name">{test.title}</td>
                    <td>{test.questionCount}</td>
                    <td>{test.totalMarks}</td>
                    <AuditCell by={test.createdBy} at={test.createdAt} when={when} />
                    <AuditCell by={test.updatedBy} at={test.updatedAt} when={when} />
                    <td>
                      <RowActions disabled={list.loading} menuLabel={`Actions for ${test.title}`} menuTestId={`button-actions-test-${test.id}`}
                        actions={[
                          { id: 'edit', tone: 'edit', icon: Pencil, label: 'Edit', ariaLabel: `Edit ${test.title}`, testId: `button-edit-test-${test.id}`, onSelect: () => onEdit(test.id) },
                          { id: 'assign', tone: 'events', icon: UserPlus, label: 'Assign', ariaLabel: `Assign ${test.title}`, testId: `button-assign-test-${test.id}`, onSelect: () => setAssigning(test) },
                        ]} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <TablePager id="tests" label="Test pages" page={data?.page ?? page} pageSize={pageSize}
        onPageSize={(size) => { setPageSize(size); setPage(1); }}
        onPrevious={() => setPage((data?.page ?? page) - 1)} onNext={() => setPage((data?.page ?? page) + 1)}
        previousDisabled={list.loading || (data?.page ?? 1) <= 1} nextDisabled={list.loading || (data?.page ?? 1) >= (data?.totalPages ?? 1)} />

      <DialogPrimitive.Root open={editing !== null} onOpenChange={(open) => { if (!open) onEdit(null); }}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="lm-overlay" />
          <DialogPrimitive.Content className="lm-dialog tr-material-dialog tr-material-dialog--wide" data-testid="dialog-test"
            onPointerDownOutside={(event) => event.preventDefault()}>
            <DialogHeading icon={editing === 'new' ? Plus : Pencil} tone={editing === 'new' ? 'add' : 'edit'} title={editing === 'new' ? 'New test' : 'Edit test'}>
              Objective answers are marked automatically. You mark subjective answers.
            </DialogHeading>
            {editing !== null && <TestEditor key={editing} id={editing} onClose={() => onEdit(null)} onAuthLost={onAuthLost}
              onSaved={() => { onEdit(null); list.refresh(); }} />}
            <DialogPrimitive.Close className="lm-close" aria-label="Close"><X size={18} aria-hidden="true" /></DialogPrimitive.Close>
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>

      <DialogPrimitive.Root open={!!assigning} onOpenChange={(open) => { if (!open) setAssigning(null); }}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="lm-overlay" />
          <DialogPrimitive.Content className="lm-dialog tr-material-dialog" data-testid="dialog-assign-test">
            <DialogHeading icon={UserPlus} tone="add" title="Assign test">
              {assigning?.title}. Choose who should take it. No email is sent.
            </DialogHeading>
            {assigning && <AssignTest test={assigning} onClose={() => setAssigning(null)} onAssigned={list.refresh} onAuthLost={onAuthLost} />}
            <DialogPrimitive.Close className="lm-close" aria-label="Close"><X size={18} aria-hidden="true" /></DialogPrimitive.Close>
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>
    </>
  );
}
