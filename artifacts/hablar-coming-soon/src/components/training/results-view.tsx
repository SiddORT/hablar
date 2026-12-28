import { useEffect, useRef, useState } from 'react';
import {
  assignAgentTest, getTestAttempt, getTestAttempts, reviewTestAttempt,
  type TestAttempt, type TestAttemptDetail, type TestAttemptQuestion,
} from '@workspace/api-client-react';
import { ClipboardCheck, ListTree, RotateCcw, Search } from 'lucide-react';
import { Rainbow } from '@/components/rainbow-text';
import { RowActions } from '@/components/row-actions';
import { TablePager } from '@/components/table-pager';
import { ThemedSelect } from '@/components/themed-select';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { notify } from '@/hooks/use-toast';
import { explain, READ, WRITE } from './admin-errors';
import { TEST_STATUS_LABELS } from './format';
import { useLoad } from './use-load';

type When = (value: string | null | undefined) => string;
type AuthLost = (message: string) => void;
const STATUSES = [
  { value: 'all', label: 'All statuses' }, { value: 'not_started', label: 'Not started' },
  { value: 'submitted', label: 'Submitted' }, { value: 'passed', label: 'Passed' }, { value: 'failed', label: 'Failed' },
] as const;

function Question({ question, index, attempt, given, onMark }: {
  question: TestAttemptQuestion; index: number; attempt: TestAttemptDetail; given: string; onMark: (value: string) => void;
}) {
  const submitted = attempt.status !== 'not_started';
  return (
    <li className="tr-card" data-testid={`card-answer-${index + 1}`}>
      <div className="tr-card-head">
        <strong>Question {index + 1} · {question.kind === 'objective' ? 'Objective' : 'Subjective'}</strong>
        <span className="aw-muted">{question.marks} mark{question.marks === 1 ? '' : 's'}</span>
      </div>
      <p className="tr-text">{question.prompt}</p>
      {question.kind === 'objective' ? (
        <>
          <ul className="tr-answer-choices">
            {question.choices.map((text, at) => (
              <li key={at} className={at === question.correctChoice ? 'is-correct' : undefined}>
                <span className="tr-text">{text}</span>
                {at === question.answerChoice && <b>Agent’s answer</b>}
                {at === question.correctChoice && <b>Correct answer</b>}
              </li>
            ))}
          </ul>
          {submitted && (
            <p className="aw-muted">
              {question.answerChoice == null ? 'Not answered. ' : ''}Marked automatically: {question.awardedMarks} of {question.marks}
            </p>
          )}
        </>
      ) : (
        <>
          {submitted && <div><span className="lm-label">Agent’s answer</span><p className="tr-text">{question.answerText || 'Not answered'}</p></div>}
          <div><span className="lm-label">Reference answer</span><p className="tr-text">{question.referenceAnswer || 'None given'}</p></div>
          {attempt.status === 'submitted' && (
            <>
              <label className="lm-label" htmlFor={`tr-given-${question.id}`}>Marks (0 to {question.marks})</label>
              <input id={`tr-given-${question.id}`} className="lm-input tr-marks" type="number" inputMode="numeric" min={0} max={question.marks} step={1}
                value={given} onChange={(event) => onMark(event.target.value)} data-testid={`input-given-marks-${index + 1}`} />
            </>
          )}
          {(attempt.status === 'passed' || attempt.status === 'failed') && <p className="aw-muted">Marks: {question.awardedMarks} of {question.marks}</p>}
        </>
      )}
    </li>
  );
}

function AttemptDrawer({ id, onClose, onChanged, onAuthLost, when }: {
  id: string; onClose: () => void; onChanged: () => void; onAuthLost: AuthLost; when: When;
}) {
  const detail = useLoad((signal) => getTestAttempt(id, { ...READ, signal }), [id], onAuthLost);
  const [given, setGiven] = useState<Record<string, string>>({});
  const [confirming, setConfirming] = useState<'Passed' | 'Failed' | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const attempt = detail.data;
  const written = attempt?.questions.filter((question) => question.kind === 'subjective') ?? [];
  const valid = (question: TestAttemptQuestion) => {
    const value = given[question.id]?.trim();
    return !!value && Number.isInteger(Number(value)) && Number(value) >= 0 && Number(value) <= question.marks;
  };
  const marked = written.every(valid);
  const total = attempt?.questions.reduce((sum, question) => sum + (question.kind === 'objective' || attempt.status !== 'submitted'
    ? question.awardedMarks ?? 0 : valid(question) ? Number(given[question.id]) : 0), 0) ?? 0;

  function choose(result: 'Passed' | 'Failed') {
    if (!marked) { setError('Give every subjective answer whole marks within its limit.'); return; }
    setError(null);
    setConfirming(result);
  }

  async function review() {
    if (!confirming || saving) return;
    setSaving(true); setError(null);
    try {
      await reviewTestAttempt(id, { result: confirming, marks: written.map((question) => ({ questionId: question.id, marks: Number(given[question.id]) })) }, WRITE);
      notify('success', `${attempt?.agentName} ${confirming.toLowerCase()}.`);
      detail.refresh();
      onChanged();
    } catch (err) {
      const message = await explain(err, 'The result could not be saved.', onAuthLost);
      if (message) setError(message);
    }
    setSaving(false);
    setConfirming(null);
  }

  return (
    <Sheet open onOpenChange={(open) => { if (!open) onClose(); }}>
      <SheetContent side="right" className="aw-drawer aw-history-drawer" data-testid="drawer-test-attempt">
        <SheetHeader className="aw-drawer-head">
          <SheetTitle className="aw-drawer-title"><Rainbow>{attempt?.agentName ?? 'Test answers'}</Rainbow></SheetTitle>
          <SheetDescription className="aw-muted">
            {attempt ? `${attempt.title} · Attempt ${attempt.number} · ${TEST_STATUS_LABELS[attempt.status]}` : 'Answers and marks'}
          </SheetDescription>
          {attempt && (
            <p className="aw-muted">
              Assigned {when(attempt.assignedAt)}{attempt.submittedAt ? ` · Submitted ${when(attempt.submittedAt)}` : ''}
              {attempt.reviewedAt ? ` · ${attempt.reviewedBy ?? 'Reviewed'} on ${when(attempt.reviewedAt)}` : ''}
            </p>
          )}
        </SheetHeader>
        <div className="aw-drawer-body">
          {detail.failed && <div className="aw-state" role="alert"><p>We could not load these answers.</p>
            <button type="button" className="aw-btn" onClick={detail.refresh}>Try again</button></div>}
          {!attempt && !detail.failed && <p className="aw-muted" role="status">Loading answers…</p>}
          {attempt && (
            <>
              {attempt.status === 'not_started' && <p className="aw-muted">The agent has not submitted this test yet.</p>}
              <ol className="tr-cards">
                {attempt.questions.map((question, index) => (
                  <Question key={question.id} question={question} index={index} attempt={attempt} given={given[question.id] ?? ''}
                    onMark={(value) => { setGiven((current) => ({ ...current, [question.id]: value })); setConfirming(null); }} />
                ))}
              </ol>
              {attempt.status !== 'not_started' && (
                <p className="tr-section-title" data-testid="text-attempt-total">
                  Total: {total} of {attempt.totalMarks}{attempt.status === 'submitted' && !marked ? ' (subjective marks still to give)' : ''}
                </p>
              )}
              {error && <p className="form-status form-status--error" role="alert">{error}</p>}
              {attempt.status === 'submitted' && (confirming ? (
                <div className="aw-logs-actions">
                  <span className="aw-muted">The result cannot be changed afterwards.</span>
                  <button type="button" className="aw-btn" disabled={saving} onClick={() => setConfirming(null)}>Cancel</button>
                  <button type="button" className="aw-btn aw-btn--primary" disabled={saving} onClick={() => { void review(); }} data-testid="button-confirm-result">
                    {saving ? 'Saving…' : `Confirm ${confirming === 'Passed' ? 'Pass' : 'Fail'}`}
                  </button>
                </div>
              ) : (
                <div className="aw-logs-actions">
                  <button type="button" className="aw-btn aw-btn--primary" onClick={() => choose('Passed')} data-testid="button-result-pass">Pass</button>
                  <button type="button" className="aw-btn" onClick={() => choose('Failed')} data-testid="button-result-fail">Fail</button>
                </div>
              ))}
            </>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

export function ResultsView({ onAuthLost, when, version }: { onAuthLost: AuthLost; when: When; version: number }) {
  const [status, setStatus] = useState<typeof STATUSES[number]['value']>('all');
  const [draft, setDraft] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [selected, setSelected] = useState<string | null>(null);
  const [assigning, setAssigning] = useState(false);
  const returnTo = useRef<HTMLElement | null>(null);
  const list = useLoad((signal) => getTestAttempts({
    page, pageSize, ...(status !== 'all' ? { status } : {}), ...(search ? { search } : {}),
  }, { ...READ, signal }), [page, pageSize, status, search, version], onAuthLost);

  useEffect(() => {
    const timer = window.setTimeout(() => { if (draft.trim() !== search) { setSearch(draft.trim()); setPage(1); } }, 300);
    return () => window.clearTimeout(timer);
  }, [draft, search]);

  async function reassign(attempt: TestAttempt) {
    if (assigning) return;
    setAssigning(true);
    try {
      const response = await assignAgentTest({ testId: attempt.testId, agentIds: [attempt.agentId] }, WRITE);
      const result = response.results[0];
      notify(result.assigned ? 'success' : 'error', `${attempt.agentName}: ${result.message}`);
    } catch (err) {
      const message = await explain(err, 'The test could not be assigned again.', onAuthLost);
      if (message) notify('error', message);
    }
    setAssigning(false);
    list.refresh();
  }

  function show(id: string, origin: HTMLElement) { returnTo.current = origin; setSelected(id); }
  const data = list.data;
  const items = data?.items ?? [];
  const start = data ? (data.page - 1) * data.pageSize : 0;

  return (
    <>
      <div className="lm-toolbar">
        <label className="visually-hidden" htmlFor="tr-result-status">Filter by status</label>
        <ThemedSelect id="tr-result-status" value={status} options={STATUSES} onChange={(value) => { setStatus(value); setPage(1); }} data-testid="select-result-status" />
        {data && <span className="aw-muted" data-testid="text-result-total">{data.total} attempt{data.total === 1 ? '' : 's'}</span>}
        <div className="im-search" role="search">
          <label htmlFor="tr-result-search" className="visually-hidden">Search by agent or test</label>
          <span className="im-search-field">
            <Search size={15} aria-hidden="true" />
            <input id="tr-result-search" type="search" className="lm-input" placeholder="Search agent or test" value={draft} maxLength={200}
              onChange={(event) => setDraft(event.target.value)} data-testid="input-search-results" />
          </span>
        </div>
      </div>

      <div aria-busy={list.loading}>
        {list.failed && <div className="aw-state" role="alert"><p>We could not load test results.</p>
          <button type="button" className="aw-btn" onClick={list.refresh}>Try again</button></div>}
        {!list.loading && data && items.length === 0 && (
          <div className="aw-state" data-testid="text-results-empty">
            <ClipboardCheck size={28} aria-hidden="true" />
            <p>{search || status !== 'all' ? 'No attempts match these filters.' : 'No tests have been assigned yet.'}</p>
          </div>
        )}
        {items.length > 0 && (
          <div className={`aw-table-wrap${list.loading ? ' lm-stale' : ''}`} role="region" aria-label="Test results table" tabIndex={0}>
            <table className="aw-table lm-table mt-table tr-results">
              <colgroup><col className="mt-sr" /><col className="tr-col-agent" /><col className="tr-col-title" /><col /><col /><col /><col /><col /><col className="mt-action" /></colgroup>
              <thead><tr>
                <th scope="col">Sr. No.</th><th scope="col">Agent</th><th scope="col">Test</th><th scope="col">Attempt</th><th scope="col">Status</th>
                <th scope="col">Score</th><th scope="col">Assigned</th><th scope="col">Submitted</th><th scope="col" className="lm-act-h">Action</th>
              </tr></thead>
              <tbody>
                {items.map((attempt, index) => {
                  return (
                    <tr key={attempt.attemptId} data-testid={`row-attempt-${attempt.attemptId}`}>
                      <td className="lm-sr">{start + index + 1}</td>
                      <td className="lm-name">
                        <button type="button" className="tr-name" onClick={(event) => show(attempt.attemptId, event.currentTarget)}
                          data-testid={`button-attempt-${attempt.attemptId}`}>{attempt.agentName}</button>
                        <span className="aw-sub">{attempt.agentEmail}</span>
                        {attempt.agentStatus === 'Inactive' && <span className="aw-sub">Inactive agent</span>}
                      </td>
                      <td>{attempt.title}</td>
                      <td>{attempt.number}</td>
                      <td><span className={`tr-status tr-status--${attempt.status}`}>{TEST_STATUS_LABELS[attempt.status]}</span></td>
                      <td>{attempt.score == null ? '—' : `${attempt.score} of ${attempt.totalMarks}`}</td>
                      <td>{when(attempt.assignedAt)}</td>
                      <td>{when(attempt.submittedAt)}</td>
                      <td>
                        <RowActions disabled={list.loading || assigning} menuLabel={`Actions for ${attempt.agentName}, ${attempt.title}`} menuTestId={`button-actions-attempt-${attempt.attemptId}`}
                          actions={[
                            { id: 'view', tone: 'events', icon: ListTree, label: attempt.status === 'submitted' ? 'Mark answers' : 'View answers', ariaLabel: `Open answers of ${attempt.agentName}`, testId: `button-view-attempt-${attempt.attemptId}`, onSelect: (origin) => show(attempt.attemptId, origin) },
                            ...(attempt.canReassign ? [{ id: 'again', tone: 'on' as const, icon: RotateCcw, label: 'Assign again', ariaLabel: `Assign ${attempt.title} to ${attempt.agentName} again`, testId: `button-reassign-${attempt.attemptId}`, onSelect: () => { void reassign(attempt); } }] : []),
                          ]} />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <TablePager id="results" label="Test result pages" page={data?.page ?? page} pageSize={pageSize}
        onPageSize={(size) => { setPageSize(size); setPage(1); }}
        onPrevious={() => setPage((data?.page ?? page) - 1)} onNext={() => setPage((data?.page ?? page) + 1)}
        previousDisabled={list.loading || (data?.page ?? 1) <= 1} nextDisabled={list.loading || (data?.page ?? 1) >= (data?.totalPages ?? 1)} />

      {selected && <AttemptDrawer id={selected} onAuthLost={onAuthLost} when={when} onChanged={list.refresh}
        onClose={() => { setSelected(null); requestAnimationFrame(() => returnTo.current?.focus()); }} />}
    </>
  );
}
