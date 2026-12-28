import { useCallback, useEffect, useRef, useState } from 'react';
import {
  getMyTest, getMyTests, keepMyTestActive, submitMyTest, type MyTest, type MyTestDetail,
} from '@workspace/api-client-react';
import { Rainbow } from '@/components/rainbow-text';
import { TEST_STATUS_LABELS } from './format';
import './training.css';

const WRITE = { headers: { 'X-Hablar-Intent': 'agent' }, credentials: 'same-origin' as const };
const READ = { credentials: 'same-origin' as const };
const statusOf = (error: unknown) => (error as { status?: number } | null)?.status;
const detailOf = (error: unknown) => (error as { data?: { detail?: unknown } } | null)?.data?.detail;
const label = (status: MyTest['status']) => status === 'submitted' ? 'Awaiting review' : TEST_STATUS_LABELS[status];

function TakeTest({ test, onBack, onSubmitted, onSignedOut }: {
  test: MyTest; onBack: () => void; onSubmitted: () => void; onSignedOut: () => void;
}) {
  const [detail, setDetail] = useState<MyTestDetail | null>(null);
  const [choices, setChoices] = useState<Record<string, number>>({});
  const [texts, setTexts] = useState<Record<string, string>>({});
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);
  const pinged = useRef(Date.now());
  const signedOut = useRef(onSignedOut);
  signedOut.current = onSignedOut;

  const fail = useCallback((err: unknown, fallback: string) => {
    if (statusOf(err) === 401) { signedOut.current(); return; }
    const reason = detailOf(err);
    setError(typeof reason === 'string' ? reason : fallback);
  }, []);

  useEffect(() => {
    let current = true;
    getMyTest(test.attemptId, READ)
      .then((next) => { if (current) setDetail(next); })
      .catch((err) => { if (current) fail(err, 'This test could not be opened. Please try again.'); });
    return () => { current = false; };
  }, [test.attemptId, fail]);

  /** Answering keeps the session alive, at most once a minute. */
  function answered() {
    setConfirming(false);
    if (Date.now() - pinged.current < 60_000) return;
    pinged.current = Date.now();
    keepMyTestActive(test.attemptId, WRITE).catch((err) => { if (statusOf(err) === 401) signedOut.current(); });
  }

  const questions = detail?.questions ?? [];
  const unanswered = questions.filter((question) => question.kind === 'objective'
    ? choices[question.id] === undefined : !texts[question.id]?.trim()).length;

  async function submit() {
    if (busy.current) return;
    busy.current = true; setSending(true); setError(null);
    try {
      await submitMyTest(test.attemptId, {
        answers: questions.map((question) => question.kind === 'objective'
          ? { questionId: question.id, choice: choices[question.id] ?? null }
          : { questionId: question.id, text: texts[question.id] ?? null }),
      }, WRITE);
      onSubmitted();
    } catch (err) {
      fail(err, 'Your answers could not be submitted. They are still here; please try again.');
      setConfirming(false);
    } finally {
      busy.current = false; setSending(false);
    }
  }

  return (
    <>
      <div className="tr-actions"><button type="button" className="tr-button" onClick={onBack} disabled={sending} data-testid="button-test-back">Back to my tests</button></div>
      <h2 className="tr-section-title tr-test-title"><Rainbow>{test.title}</Rainbow></h2>
      {!detail && !error && <p className="tr-muted" role="status">Opening the test…</p>}
      {detail && detail.status !== 'not_started' && <p className="tr-muted" role="status">This test has already been submitted.</p>}
      {questions.length > 0 && (
        <>
          <p className="tr-muted">You can submit once. Your answers are kept only when you press Submit, so finish before leaving this page.</p>
          <ol className="tr-questions">
            {questions.map((question, index) => (
              <li className="tr-question" key={question.id} data-testid={`question-${index + 1}`}>
                <span className="tr-muted">Question {index + 1} of {questions.length}</span>
                {question.kind === 'objective' ? (
                  <fieldset disabled={sending}>
                    <legend>{question.prompt}</legend>
                    {question.choices.map((text, at) => (
                      <label className="aw-choice" key={at}>
                        <input type="radio" name={question.id} checked={choices[question.id] === at} data-testid={`radio-answer-${index + 1}-${at + 1}`}
                          onChange={() => { setChoices((current) => ({ ...current, [question.id]: at })); answered(); }} />
                        <span>{text}</span>
                      </label>
                    ))}
                  </fieldset>
                ) : (
                  <>
                    <label className="tr-text" htmlFor={`answer-${question.id}`}>{question.prompt}</label>
                    <textarea id={`answer-${question.id}`} maxLength={5000} disabled={sending} value={texts[question.id] ?? ''} data-testid={`input-answer-${index + 1}`}
                      onChange={(event) => { const value = event.target.value; setTexts((current) => ({ ...current, [question.id]: value })); answered(); }} />
                  </>
                )}
              </li>
            ))}
          </ol>
        </>
      )}
      {error && <p className="form-status form-status--error" role="alert">{error}</p>}
      {questions.length > 0 && (confirming ? (
        <div className="tr-actions">
          <p className="tr-muted" role="alert">
            {unanswered ? `${unanswered} question${unanswered === 1 ? ' is' : 's are'} not answered. ` : ''}Submit your answers? You cannot change them afterwards.
          </p>
          <button type="button" className="tr-button" onClick={() => setConfirming(false)} disabled={sending}>Keep editing</button>
          <button type="button" className="tr-button tr-button--primary" onClick={() => { void submit(); }} disabled={sending} data-testid="button-test-confirm">
            {sending ? 'Submitting…' : 'Yes, submit'}
          </button>
        </div>
      ) : (
        <div className="tr-actions">
          <button type="button" className="tr-button tr-button--primary" onClick={() => setConfirming(true)} data-testid="button-test-submit">Submit test</button>
        </div>
      ))}
    </>
  );
}

export function AgentTests({ onSignedOut }: { onSignedOut: () => void }) {
  const [items, setItems] = useState<MyTest[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState<MyTest | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const signedOut = useRef(onSignedOut);
  signedOut.current = onSignedOut;

  const load = useCallback(() => {
    getMyTests(READ)
      .then((next) => { setItems(next.items); setFailed(false); })
      .catch((err) => { if (statusOf(err) === 401) signedOut.current(); else setFailed(true); });
  }, []);

  useEffect(() => {
    load();
    window.addEventListener('focus', load);
    return () => window.removeEventListener('focus', load);
  }, [load]);

  const show = (test: MyTest | null) => {
    setNotice(null);
    setOpen(test);
    document.querySelector('.app-scrollport')?.scrollTo(0, 0);
  };

  return (
    <section className="tr-portal" aria-labelledby="agent-heading" data-testid="section-tests">
      <h1 id="agent-heading"><Rainbow>My tests</Rainbow></h1>
      {open ? (
        <TakeTest key={open.attemptId} test={open} onSignedOut={onSignedOut} onBack={() => { show(null); load(); }}
          onSubmitted={() => { show(null); setNotice('Your answers were submitted and are awaiting review.'); load(); }} />
      ) : (
        <>
          {notice && <p className="form-status form-status--success" role="status">{notice}</p>}
          {failed && (
            <p className="tr-muted" role="alert">
              We could not load your tests. <button type="button" className="tr-button" onClick={load}>Try again</button>
            </p>
          )}
          {!items && !failed && <p className="tr-muted" role="status">Loading your tests…</p>}
          {items?.length === 0 && <p className="tr-muted" data-testid="text-tests-none">No tests have been assigned to you yet.</p>}
          {!!items?.length && (
            <ul className="tr-list">
              {items.map((test) => (
                <li className="tr-item" key={test.attemptId} data-testid={`item-test-${test.attemptId}`}>
                  <div className="tr-item-text">
                    <strong>{test.title}</strong>
                    <span>{test.questionCount} question{test.questionCount === 1 ? '' : 's'}{test.number > 1 ? ` · Attempt ${test.number}` : ''}</span>
                  </div>
                  <span className={`tr-status tr-status--${test.status}`} data-testid={`status-test-${test.attemptId}`}>{label(test.status)}</span>
                  {test.status === 'not_started' && (
                    <button type="button" className="tr-button" onClick={() => show(test)} aria-label={`Start ${test.title}`}
                      data-testid={`button-test-start-${test.attemptId}`}>Start</button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
