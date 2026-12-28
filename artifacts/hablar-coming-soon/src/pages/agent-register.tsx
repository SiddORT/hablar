import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'wouter';
import { registerAgent, sendAgentCode, type AgentInput } from '@workspace/api-client-react';
import { ArrowLeft, ArrowUpRight } from 'lucide-react';
import { AgentForm } from '@/components/agent-form';
import { BrandLogo } from '@/components/brand-logo';
import { CodeInput, holdCodeStatus, isCodeRejection, type CodeStatus } from '@/components/code-input';
import { playCodeResult } from '@/components/code-result';
import { PortalShell } from '@/components/portal-shell';
import { WelcomeCelebration } from '@/components/welcome-celebration';
import listeningArt from '@/assets/agent-register-armchairs.webp';
import { Rainbow } from '@/components/rainbow-text';

type Failure = { status?: number; data?: { detail?: unknown }; headers?: Headers };

function explain(error: unknown, fallback: string) {
  const { status, data } = error as Failure;
  if ((status === 409 || status === 422 || status === 429 || status === 503) && typeof data?.detail === 'string') return data.detail;
  if (status === 429) return 'Too many attempts. Please wait a little before trying again.';
  if (error instanceof TypeError) return 'The connection was interrupted, so we could not confirm that. Please try again.';
  return fallback;
}

export default function AgentRegisterPage() {
  const [stage, setStage] = useState<'details' | 'code' | 'done'>('details');
  /** What the form last submitted; sent again with the code. */
  const [submitted, setSubmitted] = useState<{ input: AgentInput; password: string } | null>(null);
  const [code, setCode] = useState('');
  const [codeStatus, setCodeStatus] = useState<CodeStatus>('idle');
  /** The address a usable code was last sent to. */
  const [sentTo, setSentTo] = useState('');
  const [minutes, setMinutes] = useState(10);
  const [resendAt, setResendAt] = useState(0);
  const [wait, setWait] = useState(0);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState<'' | 'send' | 'verify'>('');
  const pending = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const moved = useRef(false);

  useEffect(() => {
    const tick = () => setWait(Math.max(0, Math.ceil((resendAt - Date.now()) / 1000)));
    tick();
    if (resendAt <= Date.now()) return;
    const timer = window.setInterval(tick, 500);
    return () => window.clearInterval(timer);
  }, [resendAt]);

  // The browser's Back button leaves the code step for the form, which is kept as it was.
  useEffect(() => {
    const back = () => setStage((current) => (current === 'code' ? 'details' : current));
    window.addEventListener('popstate', back);
    return () => window.removeEventListener('popstate', back);
  }, []);

  useEffect(() => {
    // Not on first load: only when the applicant moves between stages.
    if (!moved.current) return;
    heading.current?.focus();
    heading.current?.scrollIntoView({ block: 'center' });
  }, [stage]);

  function go(next: typeof stage) {
    moved.current = true;
    setStage(next);
  }

  /** Resolves to a message to show, or null once the code step is on screen. */
  async function sendCode(input: AgentInput) {
    try {
      // The form only submits once the consent box is ticked.
      const sent = await sendAgentCode({ ...input, consent: true });
      setSentTo(input.email.toLowerCase());
      setMinutes(sent.expiresInMinutes);
      setResendAt(Date.now() + sent.resendAfterSeconds * 1000);
      setCode('');
      return null;
    } catch (failure) {
      const { status, headers } = failure as Failure;
      const retry = Number(headers?.get('Retry-After'));
      if (status === 429 && retry > 0) setResendAt(Date.now() + retry * 1000);
      return explain(failure, 'The code could not be sent. Please try again.');
    }
  }

  async function submitDetails(input: AgentInput, password: string) {
    setSubmitted({ input, password });
    setError(''); setNotice('');
    // A code just sent to this address still works, so there is nothing new to send.
    const message = wait > 0 && input.email.toLowerCase() === sentTo ? null : await sendCode(input);
    if (!message) go('code');
    return message;
  }

  async function resend() {
    if (pending.current || !submitted) return;
    pending.current = true; setBusy('send'); setError(''); setNotice('');
    const message = await sendCode(submitted.input);
    if (message) setError(message);
    else setNotice('We have emailed you a new code. Earlier codes no longer work.');
    pending.current = false; setBusy('');
  }

  async function verify(entered = code) {
    if (pending.current || !submitted) return;
    if (!/^\d{6}$/.test(entered)) { setError('Enter the six-digit code from the email.'); return; }
    pending.current = true; setBusy('verify'); setError(''); setNotice(''); setCodeStatus('checking');
    try {
      const result = await registerAgent({ ...submitted.input, consent: true, code: entered, password: submitted.password });
      setConfirmation(result.message);
      setCodeStatus('correct');
      await holdCodeStatus();
      playCodeResult('success');
      go('done');
    } catch (failure) {
      const { status } = failure as Failure;
      const message = explain(failure, 'Your registration could not be saved. Please try again.');
      if (status === 409) {
        // The code is used up: go back so the details can be changed.
        setSentTo(''); setCode(''); setResendAt(0);
        go('details');
      }
      setError(message);
      if (status === 422 && isCodeRejection(message)) {
        setCodeStatus('wrong');
        await holdCodeStatus();
        playCodeResult('error');
        setCode('');
      }
    } finally {
      pending.current = false; setBusy(''); setCodeStatus('idle');
    }
  }

  const firstName = submitted?.input.name.split(/\s+/)[0];

  return (
    <PortalShell labelledBy="agent-register-heading" register>
      <div className="register-split register-split--registration">
        <div className="register-art">
          <img className="register-art__image" src={listeningArt} alt="Illustration of two empty armchairs and two steaming cups on a small table by an arched sunset window, with speech bubbles and plants" width={900} height={1200} />
          <Link href="/" className="register-logo" aria-label="HABLAR home" data-testid="link-home">
            <BrandLogo src={`${import.meta.env.BASE_URL}brand/hablar-logo-transparent.png`} alt="HABLAR — Your safe space to express" />
          </Link>
        </div>
        <div className={`agent-card${stage === 'done' ? ' agent-card--confirmed' : ''}`}>
          <div className="register-intro">
            <span className="section-kicker">Agent portal</span>
            <h1 id="agent-register-heading" ref={heading} tabIndex={-1}>
              <Rainbow>{stage === 'done' ? `Congratulations, ${firstName}!` : stage === 'code' ? 'Check your email' : 'Register as an agent'}</Rainbow>
            </h1>
            {stage === 'details' && <p>Tell us about yourself. Every field is needed unless marked optional.</p>}
            {stage === 'code' && <p data-testid="text-agent-sent">We emailed a six-digit code to <strong>{sentTo}</strong>. It works for {minutes} minutes. Check your spam folder if you cannot see it.</p>}
          </div>
          {stage === 'done' ? (
            <WelcomeCelebration>
              <p data-testid="text-agent-confirmation">{confirmation}</p>
              <p>Once an admin activates you, sign in with your email address and the password you chose.</p>
            </WelcomeCelebration>
          ) : (
            <>
              {stage === 'details' && error && <p className="form-status form-status--error" role="alert" data-testid="text-agent-register-error">{error}</p>}
              {/* Kept mounted during the code step, so nothing typed is lost. */}
              <div hidden={stage !== 'details'}>
                <AgentForm requireConsent choosePassword twoStep onSubmit={submitDetails} actions={(saving) => (
                  <button key="submit" type="submit" className="button-primary" disabled={saving} data-testid="button-register-agent">
                    {saving ? 'Sending…' : 'Email me a code'} <ArrowUpRight size={17} aria-hidden="true" />
                  </button>
                )} />
              </div>
              {stage === 'code' && (
                <form className="agent-form" onSubmit={(event) => { event.preventDefault(); void verify(); }} noValidate>
                  <div className="agent-field agent-field--wide">
                    <label htmlFor="agent-code">Verification code</label>
                    <CodeInput id="agent-code" required value={code} status={codeStatus} busy={!!busy}
                      data-testid="input-agent-code" aria-invalid={!!error} aria-describedby={error ? 'agent-code-error' : undefined}
                      onChange={(next) => { setCode(next); setError(''); }} onComplete={(entered) => { void verify(entered); }} />
                  </div>
                  {error && <p id="agent-code-error" className="form-status form-status--error agent-field--wide" role="alert" data-testid="text-agent-form-error">{error}</p>}
                  <p className="agent-hint agent-field--wide" role="status" data-testid="text-agent-notice">{notice}</p>
                  <div className="agent-actions agent-field--wide">
                    <button type="submit" className="button-primary" disabled={!!busy} data-testid="button-agent-verify">
                      {busy === 'verify' ? 'Checking…' : 'Verify and register'} <ArrowUpRight size={17} aria-hidden="true" />
                    </button>
                  </div>
                  <button type="button" className="agent-back agent-field--wide" onClick={() => { setError(''); setNotice(''); go('details'); }} disabled={!!busy} data-testid="button-agent-change-details">
                    <ArrowLeft size={16} aria-hidden="true" /> Change details
                  </button>
                  <button type="button" className="agent-back agent-field--wide" onClick={() => { void resend(); }} disabled={!!busy || wait > 0} data-testid="button-agent-resend">
                    {busy === 'send' ? 'Sending…' : wait > 0 ? `Send a new code in ${wait}s` : 'Send a new code'}
                  </button>
                </form>
              )}
            </>
          )}
          <Link href="/portals" className="admin-back" data-testid="link-back-portals">
            <ArrowLeft size={16} aria-hidden="true" /> All portals
          </Link>
        </div>
      </div>
    </PortalShell>
  );
}
