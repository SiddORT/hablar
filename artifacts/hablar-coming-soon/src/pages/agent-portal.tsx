import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useLocation } from 'wouter';
import {
  agentCodeLogin, agentLogin, agentLogout, changeAgentPassword, getAgentSession, getAgentSessions,
  requestAgentPasswordReset, requestAgentSignInCode, resetAgentPassword, revokeAgentSession, setAgentPassword,
  type AgentPortalSession, type AgentSession, type AgentSignInCodeSent,
} from '@workspace/api-client-react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { ArrowLeft, ArrowUpRight, Check, Eye, EyeOff, KeyRound, Monitor, X } from 'lucide-react';
import { DialogHeading } from '@/components/admin-dialogs';
import { AgentPanel } from '@/components/agent-panel';
import { BrandLogo } from '@/components/brand-logo';
import { CodeInput, holdCodeStatus, type CodeStatus } from '@/components/code-input';
import { playCodeResult } from '@/components/code-result';
import { passwordProblem } from '@/lib/password';
import { PortalShell } from '@/components/portal-shell';
import listeningArt from '@/assets/agent-register-armchairs.webp';
import phoneArt from '@/assets/caller-phone-call.webp';
import { Rainbow } from '@/components/rainbow-text';
import '@/components/agent-form.css';
import { AgentTraining } from '@/components/training/agent-training';

const WRITE = { headers: { 'X-Hablar-Intent': 'agent' }, credentials: 'same-origin' as const };
const READ = { credentials: 'same-origin' as const };
const LOGIN = '/portals/agent-login';
const HOME = '/portals/agent';
// The training email links to sign-in with ?next=training.
const afterSignIn = () => new URLSearchParams(window.location.search).get('next') === 'training' ? `${HOME}#training` : HOME;

const statusOf = (error: unknown) => (error as { status?: number } | null)?.status;

function formatSessionTime(value: string) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
}

function describeSessionDevice(userAgent: string) {
  const browser = /Edg(?:e|A|iOS)?\//.test(userAgent) ? 'Microsoft Edge'
    : /OPR\//.test(userAgent) ? 'Opera'
      : /(?:Chrome|CriOS)\//.test(userAgent) ? 'Google Chrome'
        : /(?:Firefox|FxiOS)\//.test(userAgent) ? 'Firefox'
          : /Safari\//.test(userAgent) ? 'Safari'
            : 'Browser';
  const platform = /iPhone|iPad|iPod/.test(userAgent) ? 'iPhone or iPad'
    : /Android/.test(userAgent) ? 'Android device'
      : /Windows/.test(userAgent) ? 'Windows'
        : /Mac OS X|Macintosh/.test(userAgent) ? 'Mac'
          : /Linux/.test(userAgent) ? 'Linux'
            : 'device';
  return `${browser} on ${platform}`;
}

function problem(error: unknown, fallback: string) {
  const status = statusOf(error);
  const detail = (error as { data?: { detail?: unknown } } | null)?.data?.detail;
  if ((status === 400 || status === 401 || status === 422) && typeof detail === 'string') return detail;
  if (status === 429) return 'Too many attempts. Please wait a little before trying again.';
  if (error instanceof TypeError) return 'The connection was interrupted. Please check it and try again.';
  return fallback;
}

export function AgentCard({ children, busy = false, split = false, kicker = 'Agent portal', phone = false, phoneArtOnMobile = false }: {
  children: ReactNode; busy?: boolean; split?: boolean; kicker?: string; phone?: boolean; phoneArtOnMobile?: boolean;
}) {
  return (
    <PortalShell labelledBy="agent-heading" admin={!split} register={split}>
      {split ? (
        <div className={`register-split${phoneArtOnMobile ? ' register-split--phone-art-mobile' : ''}`}>
          <div className="register-art">
            <img className={`register-art__image${phone ? ' register-art__image--phone' : ''}`} src={phone ? phoneArt : listeningArt}
              alt={phone
                ? 'Illustration of a person seen from behind, talking on a phone in a yellow armchair by an arched sunset window, with speech bubbles, plants and a steaming cup on a small table'
                : 'Illustration of two empty armchairs and two steaming cups on a small table by an arched sunset window, with speech bubbles and plants'} width={900} height={1200} />
            <Link href="/" className="register-logo" aria-label="HABLAR home">
              <BrandLogo src={`${import.meta.env.BASE_URL}brand/hablar-logo-transparent.png`} alt="HABLAR — Your safe space to express" />
            </Link>
          </div>
          <section className="agent-card agent-auth-card" aria-busy={busy}>
            <span className="section-kicker">{kicker}</span>
            {children}
          </section>
        </div>
      ) : (
        <section className="admin-card" aria-busy={busy}>
          <Link href="/" className="admin-card-logo" aria-label="HABLAR home">
            <BrandLogo src={`${import.meta.env.BASE_URL}brand/hablar-logo-transparent.png`} alt="HABLAR — Your safe space to express" />
          </Link>
          <span className="section-kicker">{kicker}</span>
          {children}
        </section>
      )}
    </PortalShell>
  );
}

export function AllPortals() {
  return (
    <Link href="/portals" className="admin-back" data-testid="link-back-portals">
      <ArrowLeft size={16} aria-hidden="true" /> All portals
    </Link>
  );
}

export function PasswordField({ name, label, autoComplete, disabled, minLength, prefix = 'agent' }: {
  name: string; label: string; autoComplete: string; disabled: boolean; minLength?: number; prefix?: string;
}) {
  const [shown, setShown] = useState(false);
  const id = `${prefix}-${name}`;
  return (
    <>
      <label className="form-label" htmlFor={id}>{label} <span aria-hidden="true">*</span></label>
      <div className="admin-password-field">
        <input className="contact-input" id={id} name={name} type={shown ? 'text' : 'password'} autoComplete={autoComplete}
          required minLength={minLength} maxLength={1024} disabled={disabled} data-testid={`input-${id}`} />
        <button className="admin-password-toggle" type="button" onClick={() => setShown((value) => !value)}
          aria-label={`${shown ? 'Hide' : 'Show'} ${label.toLowerCase()}`} aria-controls={id} disabled={disabled}>
          {shown ? <EyeOff size={20} aria-hidden="true" /> : <Eye size={20} aria-hidden="true" />}
        </button>
      </div>
    </>
  );
}

export function FormError({ children }: { children: string | null }) {
  return children ? <p className="form-status form-status--error" role="alert" data-testid="text-agent-error">{children}</p> : null;
}

function RememberMe({ checked, onChange, disabled }: {
  checked: boolean; onChange: (checked: boolean) => void; disabled: boolean;
}) {
  return (
    <label className="agent-remember">
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)}
        disabled={disabled} data-testid="checkbox-agent-remember" />
      Remember me
    </label>
  );
}

function PasswordLinkPage({ reset = false }: { reset?: boolean }) {
  // The token arrives in the fragment; it is then removed from the address bar and history.
  const [token] = useState(() => new URLSearchParams(window.location.hash.slice(1)).get('token') ?? '');
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (window.location.hash) window.history.replaceState(window.history.state, '', window.location.pathname);
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    const data = new FormData(event.currentTarget);
    const password = String(data.get('password') || '');
    const weak = passwordProblem(password);
    if (weak) { setError(weak); return; }
    if (password !== data.get('confirm')) { setError('The two passwords do not match.'); return; }
    setError(null);
    setSubmitting(true);
    try {
      if (reset) await resetAgentPassword({ token, password }, WRITE);
      else await setAgentPassword({ token, password }, WRITE);
      setDone(true);
    } catch (err) {
      setError(problem(err, 'Your password could not be saved. Please try again.'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AgentCard split>
      <h1 id="agent-heading"><Rainbow>{done ? (reset ? 'Password updated' : 'Password set') : (reset ? 'Reset your password' : 'Set your password')}</Rainbow></h1>
      {done ? (
        <div role="status">
          <div className="admin-check" aria-hidden="true"><Check size={24} /></div>
          <p className="admin-lede">{reset ? 'Your new password is ready. Sign in with it to return to the agent portal.' : 'You can now sign in with your email address and new password.'}</p>
          <Link href={LOGIN} className="button-primary form-submit" data-testid="link-agent-login">
            Go to sign in <ArrowUpRight size={17} aria-hidden="true" />
          </Link>
        </div>
      ) : !token ? (
        <p className="admin-lede" data-testid="text-agent-no-link">
          {reset ? 'Open this page from the password reset email.' : 'Open this page from the link in your invitation email.'}
        </p>
      ) : (
        <>
          <p className="admin-lede">Choose at least 8 characters and avoid common passwords such as “12345678” or “password.”</p>
          <form className="admin-form" onSubmit={submit} noValidate>
            <PasswordField name="password" label="New password" autoComplete="new-password" minLength={8} disabled={submitting} />
            <PasswordField name="confirm" label="Confirm password" autoComplete="new-password" disabled={submitting} />
            <button className="button-primary form-submit" type="submit" disabled={submitting} data-testid="button-set-password">
              {submitting ? 'Saving…' : 'Set password'} <ArrowUpRight size={17} aria-hidden="true" />
            </button>
            <FormError>{error}</FormError>
          </form>
        </>
      )}
      <AllPortals />
    </AgentCard>
  );
}

export function AgentSetPasswordPage() {
  return <PasswordLinkPage />;
}

export function AgentResetPasswordPage() {
  return <PasswordLinkPage reset />;
}

export function AgentLoginPage() {
  const [, navigate] = useLocation();
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [requestingReset, setRequestingReset] = useState(false);
  const [resetSent, setResetSent] = useState(false);
  const [resetMessage, setResetMessage] = useState('');
  const [method, setMethod] = useState<'password' | 'otp'>('password');
  const [remember, setRemember] = useState(false);
  const [identifier, setIdentifier] = useState('');
  /** Set once a code has been asked for: the reply to show while it is entered. */
  const [sent, setSent] = useState<AgentSignInCodeSent | null>(null);
  const [code, setCode] = useState('');
  const [codeStatus, setCodeStatus] = useState<CodeStatus>('idle');
  const verifying = useRef(false);
  const [resendAt, setResendAt] = useState(0);
  const [wait, setWait] = useState(0);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    let current = true;
    getAgentSession(READ).then(() => { if (current) navigate(afterSignIn(), { replace: true }); }).catch(() => {});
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
    if (!identifier.trim()) { setError('Enter your email address or mobile number.'); return; }
    setError(null); setNotice('');
    setSubmitting(true);
    try {
      const result = await requestAgentSignInCode({ identifier: identifier.trim() }, WRITE);
      setSent(result);
      setCode('');
      setResendAt(Date.now() + result.resendAfterSeconds * 1000);
      if (resending) setNotice('New code requested. If one was emailed, earlier codes no longer work.');
    } catch (err) {
      const { status, data, headers } = err as { status?: number; data?: { detail?: unknown }; headers?: Headers };
      const retry = Number(headers?.get('Retry-After'));
      if (status === 429 && retry > 0 && retry <= 60) setResendAt(Date.now() + retry * 1000);
      // These replies say what to do, and are the same whether or not an account matches.
      setError((status === 429 || status === 503) && typeof data?.detail === 'string' ? data.detail
        : problem(err, 'We could not send a code just now. Please try again.'));
    } finally {
      setSubmitting(false);
    }
  }

  async function verifyCode(entered = code) {
    if (submitting || verifying.current) return;
    if (!/^\d{6}$/.test(entered)) { setError('Enter the six-digit code from the email.'); return; }
    setError(null); setNotice('');
    verifying.current = true;
    setSubmitting(true);
    setCodeStatus('checking');
    try {
      await agentCodeLogin({ identifier: identifier.trim(), code: entered, remember }, WRITE);
      setCodeStatus('correct');
      await holdCodeStatus();
      playCodeResult('success');
      navigate(afterSignIn());
    } catch (err) {
      const wrong = statusOf(err) === 401;
      setError(wrong ? 'That code is not correct or has expired. Check your email or request a new code.'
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
    const data = new FormData(form);
    const email = String(data.get('email') || '').trim();
    const password = String(data.get('password') || '');
    if (!email || !password) { setError('Please enter your email and password.'); return; }
    setError(null);
    setSubmitting(true);
    try {
      await agentLogin({ email, password, remember }, WRITE);
      navigate(afterSignIn());
    } catch (err) {
      const input = form.elements.namedItem('password') as HTMLInputElement | null;
      if (input) input.value = '';
      setError(statusOf(err) === 401 ? 'That email and password did not match. Please try again.'
        : problem(err, 'We could not sign you in just now. Please try again.'));
      setSubmitting(false);
    }
  }

  async function requestReset(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    const email = String(new FormData(event.currentTarget).get('email') || '').trim();
    if (!email) { setError('Enter your email address to request a password reset.'); return; }
    setError(null);
    setSubmitting(true);
    try {
      const result = await requestAgentPasswordReset({ email }, WRITE);
      setResetSent(true);
      setError(null);
      setResetMessage(result.message);
    } catch (err) {
      setError(problem(err, 'We could not submit the request just now. Please try again.'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AgentCard split phone>
      <h1 id="agent-heading"><Rainbow>{requestingReset ? 'Forgot your password?' : 'Agent sign in'}</Rainbow></h1>
      {requestingReset ? (
        resetSent ? (
          <div role="status" data-testid="status-agent-reset-request">
            <p className="admin-lede">{resetMessage}</p>
          </div>
        ) : (
          <>
            <p className="admin-lede">Enter your agent account email. If it matches an active account, we’ll email a reset link.</p>
            <form className="admin-form" onSubmit={requestReset} noValidate>
              <label className="form-label" htmlFor="agent-reset-email">Email address <span aria-hidden="true">*</span></label>
              <input className="contact-input" id="agent-reset-email" name="email" type="email" autoComplete="email" inputMode="email"
                required maxLength={254} disabled={submitting} data-testid="input-agent-reset-email" />
              <button className="button-primary form-submit" type="submit" disabled={submitting} data-testid="button-agent-reset-request">
                {submitting ? 'Sending request…' : 'Send reset link'} <ArrowUpRight size={17} aria-hidden="true" />
              </button>
              <FormError>{error}</FormError>
            </form>
          </>
        )
      ) : (
        <>
          <div className="agent-method" role="group" aria-label="Sign in with">
            {(['password', 'otp'] as const).map((value) => (
              <button key={value} type="button" aria-pressed={method === value} disabled={submitting}
                onClick={() => choose(value)} data-testid={`button-agent-method-${value}`}>
                {value === 'otp' ? 'OTP' : 'Password'}
              </button>
            ))}
          </div>
          {method === 'password' ? (
            <>
              <p className="admin-lede">Sign in with the password you chose when you registered, or set from your invitation.</p>
              <form key="password" className="admin-form" onSubmit={submit} noValidate>
                <label className="form-label" htmlFor="agent-email">Email address <span aria-hidden="true">*</span></label>
                <input className="contact-input" id="agent-email" name="email" type="email" autoComplete="username" inputMode="email"
                  required maxLength={254} disabled={submitting} data-testid="input-agent-email" />
                <PasswordField name="password" label="Password" autoComplete="current-password" disabled={submitting} />
                <div className="agent-signin-options">
                  <RememberMe checked={remember} onChange={setRemember} disabled={submitting} />
                  <button type="button" className="admin-back" data-testid="button-agent-forgot-password" disabled={submitting}
                    onClick={() => { setError(null); setResetSent(false); setRequestingReset(true); }}>
                    Forgot password?
                  </button>
                </div>
                <button className="button-primary form-submit" type="submit" disabled={submitting} data-testid="button-agent-login">
                  {submitting ? 'Signing you in…' : 'Sign in'} <ArrowUpRight size={17} aria-hidden="true" />
                </button>
                <FormError>{error}</FormError>
              </form>
            </>
          ) : (
            <>
              {sent ? (
                <p className="admin-lede" role="status" data-testid="text-agent-code-sent">
                  {sent.message} It works for {sent.expiresInMinutes} minutes.
                </p>
              ) : (
                <p className="admin-lede">We’ll email a six-digit sign-in code to your account email. Outside India, include your mobile’s country code.</p>
              )}
              <form key="otp" className="admin-form" onSubmit={submitOtp} noValidate>
                {sent ? (
                  <>
                    {/* Chosen before the boxes: the sixth digit signs in straight away. */}
                    <RememberMe checked={remember} onChange={setRemember} disabled={submitting} />
                    <label className="form-label" htmlFor="agent-code">Six-digit code <span aria-hidden="true">*</span></label>
                    <CodeInput id="agent-code" required autoFocus value={code} status={codeStatus} busy={submitting}
                      aria-invalid={codeStatus === 'wrong'} onChange={setCode} onComplete={(entered) => { void verifyCode(entered); }}
                      data-testid="input-agent-code" />
                  </>
                ) : (
                  <>
                    <label className="form-label" htmlFor="agent-identifier">Email address or mobile number <span aria-hidden="true">*</span></label>
                    <input className="contact-input" id="agent-identifier" name="identifier" autoComplete="username"
                      required maxLength={254} value={identifier} onChange={(event) => setIdentifier(event.target.value)}
                      disabled={submitting} data-testid="input-agent-identifier" />
                  </>
                )}
                {!sent && <RememberMe checked={remember} onChange={setRemember} disabled={submitting} />}
                <button className="button-primary form-submit" type="submit" disabled={submitting || (!sent && wait > 0)} data-testid="button-agent-code-submit">
                  {submitting ? 'Please wait…' : sent ? 'Sign in' : wait > 0 ? `Send code in ${wait}s` : 'Send code'} <ArrowUpRight size={17} aria-hidden="true" />
                </button>
                <FormError>{error}</FormError>
                {notice && <p className="form-status" role="status">{notice}</p>}
              </form>
              {sent && (
                <div className="agent-code-actions">
                  <button type="button" className="admin-back" disabled={submitting || wait > 0} data-testid="button-agent-code-resend"
                    onClick={() => { void sendCode(true); }}>
                    {wait > 0 ? `Send a new code in ${wait}s` : 'Send a new code'}
                  </button>
                  <button type="button" className="admin-back" disabled={submitting} data-testid="button-agent-code-change"
                    onClick={() => { setError(null); setNotice(''); setCode(''); setSent(null); }}>
                    Change email or mobile
                  </button>
                </div>
              )}
            </>
          )}
        </>
      )}
      {requestingReset && (
        <div>
        <button type="button" className="admin-back" data-testid="button-agent-back-to-sign-in"
          onClick={() => { setError(null); setResetSent(false); setRequestingReset(false); }}>
          <ArrowLeft size={16} aria-hidden="true" /> Back to sign in
        </button>
        </div>
      )}
      <AllPortals />
    </AgentCard>
  );
}

export function AgentHomePage() {
  const [, navigate] = useLocation();
  const [session, setSession] = useState<AgentSession | null>(null);
  const [portalSessions, setPortalSessions] = useState<AgentPortalSession[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [revokingSessionId, setRevokingSessionId] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [changingPassword, setChangingPassword] = useState(false);
  const [passwordChanged, setPasswordChanged] = useState(false);
  const [savingPassword, setSavingPassword] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const profile = useRef<HTMLButtonElement>(null);
  const signedOut = useRef(false);
  const passwordChangeInProgress = useRef(false);

  // Checked again on return and each minute, so an ended session does not linger on screen.
  useEffect(() => {
    let current = true;
    const check = () => {
      if (document.visibilityState !== 'visible' || signedOut.current) return;
      getAgentSession(READ)
        .then((next) => { if (current) { setSession(next); setError(null); } })
        .catch((err) => {
          if (!current) return;
          if (statusOf(err) === 401) {
            if (!signedOut.current && !passwordChangeInProgress.current) navigate(LOGIN, { replace: true });
          } else {
            setError('We could not check your session. Please try again shortly.');
          }
        });
      getAgentSessions(READ)
        .then((result) => {
          if (current) {
            setPortalSessions(result.items);
            setSessionsError(null);
          }
        })
        .catch((err) => {
          if (!current) return;
          if (statusOf(err) !== 401) setSessionsError('We could not load your active sessions. Please try again.');
        });
    };
    check();
    const poll = setInterval(check, 60_000);
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      current = false;
      clearInterval(poll);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [navigate]);

  async function endSession(target: AgentPortalSession) {
    if (target.current || revokingSessionId) return;
    setRevokingSessionId(target.sessionId);
    setSessionsError(null);
    try {
      await revokeAgentSession(target.sessionId, WRITE);
      setPortalSessions((current) => current?.filter((item) => item.sessionId !== target.sessionId) ?? null);
    } catch (err) {
      if (statusOf(err) === 401) {
        navigate(LOGIN, { replace: true });
      } else if (statusOf(err) === 404) {
        setPortalSessions((current) => current?.filter((item) => item.sessionId !== target.sessionId) ?? null);
      } else {
        setSessionsError('We could not end that session. Please try again.');
      }
    } finally {
      setRevokingSessionId(null);
    }
  }

  async function signOut() {
    if (leaving) return;
    setLeaving(true);
    try {
      await agentLogout(WRITE);
    } catch (err) {
      // 503 means the session ended and only its audit entry is still to be written.
      if (statusOf(err) !== 503) {
        setError('We could not confirm sign out. Check your connection and try again.');
        setLeaving(false);
        return;
      }
    }
    signedOut.current = true;
    navigate(LOGIN, { replace: true });
  }

  async function changePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (leaving || passwordChangeInProgress.current) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const currentPassword = String(data.get('currentPassword') || '');
    const newPassword = String(data.get('newPassword') || '');
    if (!currentPassword) { setPasswordError('Enter your current password.'); return; }
    const weak = passwordProblem(newPassword);
    if (weak) { setPasswordError(weak); return; }
    if (newPassword !== data.get('confirmPassword')) { setPasswordError('The two new passwords do not match.'); return; }

    setPasswordError(null);
    setSavingPassword(true);
    passwordChangeInProgress.current = true;
    try {
      await changeAgentPassword({ currentPassword, newPassword }, WRITE);
      signedOut.current = true;
      setPasswordChanged(true);
      setChangingPassword(false);
    } catch (err) {
      setPasswordError(problem(err, 'Your password could not be changed. Please try again.'));
    } finally {
      passwordChangeInProgress.current = false;
      setSavingPassword(false);
    }
  }

  if (passwordChanged || !session) {
    return (
      <AgentCard busy={!session}>
        <h1 id="agent-heading"><Rainbow>{passwordChanged ? 'Password updated' : 'One moment'}</Rainbow></h1>
        {passwordChanged ? (
          <div role="status" data-testid="status-agent-password-changed">
            <p className="admin-lede">Your password has been changed. All agent sessions have been signed out. Sign in again with your new password.</p>
            <button type="button" className="button-primary form-submit" onClick={() => navigate(LOGIN, { replace: true })} data-testid="button-agent-sign-in-again">
              Sign in again <ArrowUpRight size={17} aria-hidden="true" />
            </button>
          </div>
        ) : !error && <p className="admin-lede" role="status">Checking your session…</p>}
        <FormError>{error}</FormError>
      </AgentCard>
    );
  }

  return (
    <AgentPanel labelledBy="agent-heading" profileRef={profile} signingOut={leaving}
      onChangePassword={() => { setPasswordError(null); setError(null); setChangingPassword(true); }}
      onSignOut={() => { void signOut(); }}>
      <section className="admin-card agent-panel-card">
        <span className="section-kicker">Agent portal</span>
        <h1 id="agent-heading"><Rainbow>{`Welcome, ${session.name}`}</Rainbow></h1>
        <FormError>{error}</FormError>
        <p className="admin-lede" data-testid="text-agent-welcome">You are signed in to the HABLAR agent portal. Review your active sessions below.</p>
          <AgentTraining onSignedOut={() => { if (!signedOut.current) navigate(`${LOGIN}?next=training`, { replace: true }); }} />
          <section className="agent-sessions" aria-labelledby="agent-sessions-heading" aria-busy={portalSessions === null}>
            <h2 id="agent-sessions-heading">Active sessions</h2>
            <p className="agent-sessions__intro">Review where your agent portal is signed in. Ending a session will not sign you out here.</p>
            {portalSessions === null && !sessionsError && <p className="agent-sessions__status" role="status">Loading active sessions…</p>}
            {sessionsError && <p className="agent-sessions__status agent-sessions__status--error" role="alert" data-testid="text-agent-sessions-error">{sessionsError}</p>}
            {portalSessions?.length === 0 && <p className="agent-sessions__status" role="status">No active sessions were found.</p>}
            {!!portalSessions?.length && (
              <ul className="agent-sessions__list" data-testid="list-agent-sessions">
                {portalSessions.map((item) => (
                  <li className="agent-sessions__item" key={item.sessionId} data-testid={`item-agent-session-${item.sessionId}`}>
                    <div className="agent-sessions__icon" aria-hidden="true"><Monitor size={18} /></div>
                    <div className="agent-sessions__details">
                      <div className="agent-sessions__title">
                        <strong>{item.userAgent ? describeSessionDevice(item.userAgent) : 'Browser details unavailable'}</strong>
                        {item.current && <span className="agent-sessions__current">This session</span>}
                      </div>
                      <p>Signed in {formatSessionTime(item.startedAt)}</p>
                      <p>Last active {formatSessionTime(item.lastActivityAt)}</p>
                      {item.ip && <p>IP address {item.ip}</p>}
                    </div>
                    {!item.current && (
                      <button className="agent-sessions__revoke" type="button"
                        aria-label={`End session from ${item.userAgent ? describeSessionDevice(item.userAgent) : 'this browser'}`}
                        data-testid={`button-agent-end-session-${item.sessionId}`}
                        disabled={revokingSessionId !== null}
                        onClick={() => { void endSession(item); }}>
                        {revokingSessionId === item.sessionId
                          ? <>Ending…</>
                          : <><X size={16} aria-hidden="true" /> End session</>}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
      </section>
      <DialogPrimitive.Root open={changingPassword} onOpenChange={(open) => { if (!open && !savingPassword) setChangingPassword(false); }}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="lm-overlay" />
          <DialogPrimitive.Content className="lm-dialog ap-dialog" data-testid="dialog-agent-password"
            onPointerDownOutside={(event) => event.preventDefault()}
            onCloseAutoFocus={(event) => { event.preventDefault(); profile.current?.focus(); }}>
            <DialogHeading icon={KeyRound} tone="edit" title="Change password">
              Changing it signs out all your agent sessions.
            </DialogHeading>
            <form className="admin-form" onSubmit={changePassword} noValidate>
              <PasswordField name="currentPassword" label="Current password" autoComplete="current-password" disabled={savingPassword} />
              <PasswordField name="newPassword" label="New password" autoComplete="new-password" minLength={8} disabled={savingPassword} />
              <PasswordField name="confirmPassword" label="Confirm new password" autoComplete="new-password" disabled={savingPassword} />
              <FormError>{passwordError}</FormError>
              <div className="lm-dialog-actions">
                <DialogPrimitive.Close asChild>
                  <button type="button" className="aw-btn" disabled={savingPassword} data-testid="button-agent-cancel-password">Cancel</button>
                </DialogPrimitive.Close>
                <button type="submit" className="aw-btn aw-btn--primary" disabled={savingPassword} data-testid="button-agent-change-password">
                  {savingPassword ? 'Changing…' : 'Change password'}
                </button>
              </div>
            </form>
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>
    </AgentPanel>
  );
}
