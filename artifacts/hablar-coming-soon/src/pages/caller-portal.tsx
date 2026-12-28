import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation } from 'wouter';
import {
  callerCodeLogin, callerLogin, callerLogout, getCallerSession, requestCallerSignInCode,
  type CallerSession, type ListenerCodeSent,
} from '@workspace/api-client-react';
import { ArrowUpRight } from 'lucide-react';
import { CodeInput, holdCodeStatus, type CodeStatus } from '@/components/code-input';
import { playCodeResult } from '@/components/code-result';
import { HablarCoin } from '@/components/hablar-coin';
import { Rainbow } from '@/components/rainbow-text';
import { AgentCard, AllPortals, FormError, PasswordField } from '@/pages/agent-portal';
import '@/components/agent-form.css';

const WRITE = { headers: { 'X-Hablar-Intent': 'caller' }, credentials: 'same-origin' as const };
const READ = { credentials: 'same-origin' as const };
const LOGIN = '/portals/caller-login';
const HOME = '/portals/caller';
const KICKER = 'Caller portal';

type Failure = { status?: number; data?: { detail?: unknown }; headers?: Headers };

function problem(error: unknown, fallback: string) {
  const { status, data } = error as Failure;
  if ((status === 401 || status === 422 || status === 429 || status === 503) && typeof data?.detail === 'string') return data.detail;
  if (status === 429) return 'Too many attempts. Please wait a little before trying again.';
  if (error instanceof TypeError) return 'The connection was interrupted. Please check it and try again.';
  return fallback;
}

export function CallerLoginPage() {
  const [, navigate] = useLocation();
  const [method, setMethod] = useState<'password' | 'otp'>('password');
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [codeStatus, setCodeStatus] = useState<CodeStatus>('idle');
  const verifying = useRef(false);
  /** Set once a code has been asked for: the reply to show while it is entered. */
  const [sent, setSent] = useState<ListenerCodeSent | null>(null);
  const [resendAt, setResendAt] = useState(0);
  const [wait, setWait] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    let current = true;
    getCallerSession(READ).then(() => { if (current) navigate(HOME, { replace: true }); }).catch(() => {});
    return () => { current = false; };
  }, [navigate]);

  useEffect(() => {
    const tick = () => setWait(Math.max(0, Math.ceil((resendAt - Date.now()) / 1000)));
    tick();
    if (resendAt <= Date.now()) return;
    const timer = window.setInterval(tick, 500);
    return () => window.clearInterval(timer);
  }, [resendAt]);

  function choose(next: 'password' | 'otp') {
    if (next === method) return;
    setError(null); setNotice(''); setSent(null); setCode(''); setMethod(next);
  }

  async function sendCode(resending = false) {
    if (submitting) return;
    if (!email.trim()) { setError('Enter your email address.'); return; }
    setError(null); setNotice(''); setSubmitting(true);
    try {
      const result = await requestCallerSignInCode({ email: email.trim() }, WRITE);
      setSent(result);
      setCode('');
      setResendAt(Date.now() + result.resendAfterSeconds * 1000);
      if (resending) setNotice('New code requested. If one was emailed, earlier codes no longer work.');
    } catch (err) {
      const { status, headers } = err as Failure;
      const retry = Number(headers?.get('Retry-After'));
      if (status === 429 && Number.isSafeInteger(retry) && retry > 0) setResendAt(Date.now() + retry * 1000);
      setError(problem(err, 'We could not send a code just now. Please try again.'));
    } finally {
      setSubmitting(false);
    }
  }

  async function verifyCode(entered = code) {
    if (submitting || verifying.current) return;
    if (!/^\d{6}$/.test(entered)) { setError('Enter the six-digit code from the email.'); return; }
    verifying.current = true;
    setError(null); setNotice(''); setSubmitting(true); setCodeStatus('checking');
    try {
      await callerCodeLogin({ email: email.trim(), code: entered }, WRITE);
      setCodeStatus('correct');
      await holdCodeStatus();
      playCodeResult('success');
      navigate(HOME);
    } catch (err) {
      const wrong = (err as Failure).status === 401;
      setError(wrong ? 'That code may be incorrect or expired. Try entering it again, or request a new code if it has expired.'
        : problem(err, 'We could not sign you in just now. Please try again.'));
      if (wrong) {
        setCodeStatus('wrong');
        await holdCodeStatus();
        playCodeResult('error');
        setCode('');
      }
      setCodeStatus('idle');
      setSubmitting(false);
    } finally {
      verifying.current = false;
    }
  }

  function submitOtp(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void (sent ? verifyCode() : sendCode());
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    const form = event.currentTarget;
    const password = String(new FormData(form).get('password') || '');
    if (!email.trim() || !password) { setError('Please enter your email and password.'); return; }
    setError(null); setSubmitting(true);
    try {
      await callerLogin({ email: email.trim(), password }, WRITE);
      navigate(HOME);
    } catch (err) {
      const input = form.elements.namedItem('password') as HTMLInputElement | null;
      if (input) input.value = '';
      setError((err as Failure).status === 401 ? 'That email and password did not match. Please try again.'
        : problem(err, 'We could not sign you in just now. Please try again.'));
      setSubmitting(false);
    }
  }

  const emailField = (
    <>
      <label className="form-label" htmlFor="caller-email">Email address <span aria-hidden="true">*</span></label>
      <input className="contact-input" id="caller-email" name="email" type="email" autoComplete="username" inputMode="email"
        required maxLength={254} value={email} onChange={(event) => setEmail(event.target.value)} disabled={submitting} data-testid="input-caller-email" />
    </>
  );

  return (
    <AgentCard split phone phoneArtOnMobile kicker={KICKER}>
      <h1 id="agent-heading"><Rainbow>Caller sign in</Rainbow></h1>
      <div className="agent-method" role="group" aria-label="Sign in with">
        {(['password', 'otp'] as const).map((value) => (
          <button key={value} type="button" aria-pressed={method === value} disabled={submitting}
            onClick={() => choose(value)} data-testid={`button-caller-method-${value}`}>
            {value === 'otp' ? 'OTP' : 'Password'}
          </button>
        ))}
      </div>
      {method === 'password' ? (
        <>
          <p className="admin-lede">Sign in with the password you chose when you registered. Without one, use OTP.</p>
          <form key="password" className="admin-form" onSubmit={submit} noValidate>
            {emailField}
            <PasswordField prefix="caller" name="password" label="Password" autoComplete="current-password" disabled={submitting} />
            <button className="button-primary form-submit" type="submit" disabled={submitting} data-testid="button-caller-login">
              {submitting ? 'Signing you in…' : 'Sign in'} <ArrowUpRight size={17} aria-hidden="true" />
            </button>
            <FormError>{error}</FormError>
          </form>
        </>
      ) : (
        <>
          {sent ? (
            <p className="admin-lede" role="status" data-testid="text-caller-code-sent">{sent.message} It works for {sent.expiresInMinutes} minutes.</p>
          ) : (
            <p className="admin-lede">We’ll email a six-digit sign-in code to the address you registered with.</p>
          )}
          <form key="otp" className="admin-form" onSubmit={submitOtp} noValidate>
            {sent ? (
              <>
                <label className="form-label" htmlFor="caller-code">Six-digit code <span aria-hidden="true">*</span></label>
                <CodeInput id="caller-code" required autoFocus value={code} status={codeStatus} busy={submitting}
                  aria-invalid={codeStatus === 'wrong'} onChange={(next) => {
                    setCode(next);
                    setError((current) => current?.startsWith('Too many wrong attempts') ? current : null);
                  }} onComplete={(entered) => { void verifyCode(entered); }}
                  data-testid="input-caller-code" />
              </>
            ) : emailField}
            <button className="button-primary form-submit" type="submit" disabled={submitting || (!sent && wait > 0)} data-testid="button-caller-code-submit">
              {submitting ? 'Please wait…' : sent ? 'Sign in' : wait > 0 ? `Send code in ${wait}s` : 'Send code'} <ArrowUpRight size={17} aria-hidden="true" />
            </button>
            <FormError>{error}</FormError>
            {notice && <p className="form-status" role="status">{notice}</p>}
          </form>
          {sent && (
            <div className="agent-code-actions">
              <button type="button" className="admin-back" disabled={submitting || wait > 0} data-testid="button-caller-code-resend"
                onClick={() => { void sendCode(true); }}>
                {wait > 0 ? `Request a new code in ${wait}s` : 'Request a new code'}
              </button>
              <button type="button" className="admin-back" disabled={submitting} data-testid="button-caller-code-change"
                onClick={() => { setError(null); setNotice(''); setCode(''); setSent(null); }}>
                Change email
              </button>
            </div>
          )}
        </>
      )}
      <Link href="/portals/caller-registration" className="admin-back" data-testid="link-caller-register">
        New here? Register as a caller
      </Link>
      <AllPortals />
    </AgentCard>
  );
}

const coinsText = (coins: number) => `${coins.toLocaleString('en-IN')} ${coins === 1 ? 'coin' : 'coins'}`;

/** The expiring-soon notice, when each group of coins expires, and past expiries. */
function CoinDetails({ session }: { session: CallerSession }) {
  const soon = session.batches.filter((batch) => batch.expiringSoon);
  const soonCoins = soon.reduce((total, batch) => total + batch.coins, 0);
  return (
    <div className="caller-coins">
      {soonCoins > 0 && (
        <p className="caller-coins__notice" role="status" data-testid="text-caller-expiring-soon">
          Expiring soon: {coinsText(soonCoins)}{soon.length > 1 ? ', the first' : ''} on {soon[0].expiresOn}.
        </p>
      )}
      {session.batches.length > 0 && (
        <section aria-labelledby="caller-expiry-heading">
          <h2 id="caller-expiry-heading"><Rainbow>Your coins</Rainbow></h2>
          <ul data-testid="list-caller-batches">
            {session.batches.map((batch) => (
              <li key={batch.expiresAt ?? 'none'}>
                <strong>{coinsText(batch.coins)}</strong>
                <span>{batch.expiresOn ? `Expires ${batch.expiresOn}` : 'No expiry'}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {session.expired.length > 0 && (
        <section aria-labelledby="caller-expired-heading">
          <h2 id="caller-expired-heading"><Rainbow>Expired coins</Rainbow></h2>
          <ul data-testid="list-caller-expired">
            {session.expired.map((entry, index) => (
              <li key={`${entry.expiredAt}-${index}`}>
                <strong>{coinsText(entry.coins)}</strong>
                <span>Expired {entry.expiredOn}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

export function CallerHomePage() {
  const [, navigate] = useLocation();
  const [session, setSession] = useState<CallerSession | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [coinDesignRefreshKey, setCoinDesignRefreshKey] = useState(0);
  const signedOut = useRef(false);
  const returnCheckFrame = useRef<number | null>(null);

  // Checked again on return and each minute, so an ended session does not linger on screen.
  useEffect(() => {
    let current = true;
    const check = () => {
      if (document.visibilityState !== 'visible' || signedOut.current) return;
      getCallerSession(READ)
        .then((next) => { if (current) { setSession(next); setError(null); } })
        .catch((err) => {
          if (!current || signedOut.current) return;
          if ((err as Failure).status === 401) navigate(LOGIN, { replace: true });
          else setError('We could not check your session. Please try again shortly.');
        });
    };
    const checkOnReturn = () => {
      if (returnCheckFrame.current !== null) return;
      returnCheckFrame.current = window.requestAnimationFrame(() => {
        returnCheckFrame.current = null;
        if (document.visibilityState !== 'visible' || signedOut.current) return;
        check();
        setCoinDesignRefreshKey((key) => key + 1);
      });
    };
    check();
    const poll = setInterval(check, 60_000);
    window.addEventListener('focus', checkOnReturn);
    document.addEventListener('visibilitychange', checkOnReturn);
    return () => {
      current = false;
      clearInterval(poll);
      if (returnCheckFrame.current !== null) window.cancelAnimationFrame(returnCheckFrame.current);
      window.removeEventListener('focus', checkOnReturn);
      document.removeEventListener('visibilitychange', checkOnReturn);
    };
  }, [navigate]);

  async function signOut() {
    setLeaving(true);
    try {
      await callerLogout(WRITE);
    } catch {
      setError('We could not confirm sign out. Check your connection and try again.');
      setLeaving(false);
      return;
    }
    signedOut.current = true;
    navigate(LOGIN, { replace: true });
  }

  return (
    <AgentCard busy={!session} kicker={KICKER}>
      <h1 id="agent-heading"><Rainbow>{session ? `Welcome, ${session.name}` : 'One moment'}</Rainbow></h1>
      {session ? (
        <>
          <p className="admin-lede">You are signed in to the HABLAR caller portal.</p>
          <div className="welcome__coins caller-balance">
            {session.coins > 0 && <HablarCoin size={128} refreshKey={coinDesignRefreshKey} />}
            <p className="welcome__count" data-testid="text-caller-balance">
              <strong>{session.coins.toLocaleString('en-IN')}</strong> HABLAR {session.coins === 1 ? 'coin' : 'coins'}
            </p>
          </div>
          <CoinDetails session={session} />
          <button type="button" className="button-primary form-submit admin-logout" onClick={() => { void signOut(); }} disabled={leaving} data-testid="button-caller-logout">
            {leaving ? 'Signing out…' : 'Sign out'}
          </button>
        </>
      ) : !error && <p className="admin-lede" role="status">Checking your session…</p>}
      <FormError>{error}</FormError>
    </AgentCard>
  );
}
