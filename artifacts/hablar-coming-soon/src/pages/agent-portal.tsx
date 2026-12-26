import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useLocation } from 'wouter';
import {
  agentLogin, agentLogout, getAgentSession, requestAgentPasswordReset, resetAgentPassword,
  setAgentPassword, type AgentSession,
} from '@workspace/api-client-react';
import { ArrowLeft, ArrowUpRight, Check, Eye, EyeOff } from 'lucide-react';
import { BrandLogo } from '@/components/brand-logo';
import { PortalShell } from '@/components/portal-shell';
import listeningArt from '@/assets/agent-register-armchairs.webp';
import { Rainbow } from '@/components/rainbow-text';

const WRITE = { headers: { 'X-Hablar-Intent': 'agent' }, credentials: 'same-origin' as const };
const READ = { credentials: 'same-origin' as const };
const LOGIN = '/portals/agent-login';
const HOME = '/portals/agent';
const COMMON_PASSWORDS = new Set([
  '12345678', '123456789', 'password', 'password1',
  'qwerty123', 'abc12345', 'iloveyou', 'admin123',
]);
const COMMON_PASSWORD_ERROR = 'Choose a less common password.';

const statusOf = (error: unknown) => (error as { status?: number } | null)?.status;

function problem(error: unknown, fallback: string) {
  const status = statusOf(error);
  const detail = (error as { data?: { detail?: unknown } } | null)?.data?.detail;
  if ((status === 400 || status === 422) && typeof detail === 'string') return detail;
  if (status === 429) return 'Too many attempts. Please wait a little before trying again.';
  if (error instanceof TypeError) return 'The connection was interrupted. Please check it and try again.';
  return fallback;
}

function AgentCard({ children, busy = false, split = false }: { children: ReactNode; busy?: boolean; split?: boolean }) {
  return (
    <PortalShell labelledBy="agent-heading" admin={!split} register={split}>
      {split ? (
        <div className="register-split">
          <div className="register-art">
            <img className="register-art__image" src={listeningArt} alt="Illustration of two empty armchairs and two steaming cups on a small table by an arched sunset window, with speech bubbles and plants" width={900} height={1200} />
            <Link href="/" className="register-logo" aria-label="HABLAR home">
              <BrandLogo src={`${import.meta.env.BASE_URL}brand/hablar-logo-transparent.png`} alt="HABLAR — Your safe space to express" />
            </Link>
          </div>
          <section className="agent-card agent-auth-card" aria-busy={busy}>
            <span className="section-kicker">Agent portal</span>
            {children}
          </section>
        </div>
      ) : (
        <section className="admin-card" aria-busy={busy}>
          <Link href="/" className="admin-card-logo" aria-label="HABLAR home">
            <BrandLogo src={`${import.meta.env.BASE_URL}brand/hablar-logo-transparent.png`} alt="HABLAR — Your safe space to express" />
          </Link>
          <span className="section-kicker">Agent portal</span>
          {children}
        </section>
      )}
    </PortalShell>
  );
}

function AllPortals() {
  return (
    <Link href="/portals" className="admin-back" data-testid="link-back-portals">
      <ArrowLeft size={16} aria-hidden="true" /> All portals
    </Link>
  );
}

function PasswordField({ name, label, autoComplete, disabled, minLength }: {
  name: string; label: string; autoComplete: string; disabled: boolean; minLength?: number;
}) {
  const [shown, setShown] = useState(false);
  const id = `agent-${name}`;
  return (
    <>
      <label className="form-label" htmlFor={id}>{label} <span aria-hidden="true">*</span></label>
      <div className="admin-password-field">
        <input className="contact-input" id={id} name={name} type={shown ? 'text' : 'password'} autoComplete={autoComplete}
          required minLength={minLength} maxLength={1024} disabled={disabled} data-testid={`input-agent-${name}`} />
        <button className="admin-password-toggle" type="button" onClick={() => setShown((value) => !value)}
          aria-label={`${shown ? 'Hide' : 'Show'} ${label.toLowerCase()}`} aria-controls={id} disabled={disabled}>
          {shown ? <EyeOff size={20} aria-hidden="true" /> : <Eye size={20} aria-hidden="true" />}
        </button>
      </div>
    </>
  );
}

function FormError({ children }: { children: string | null }) {
  return children ? <p className="form-status form-status--error" role="alert" data-testid="text-agent-error">{children}</p> : null;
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
    if (password.length < 8) { setError('Use a password of at least 8 characters.'); return; }
    if (COMMON_PASSWORDS.has(password.toLowerCase())) { setError(COMMON_PASSWORD_ERROR); return; }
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

  useEffect(() => {
    let current = true;
    getAgentSession(READ).then(() => { if (current) navigate(HOME, { replace: true }); }).catch(() => {});
    return () => { current = false; };
  }, [navigate]);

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
      await agentLogin({ email, password }, WRITE);
      navigate(HOME);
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
    <AgentCard split>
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
          <p className="admin-lede">Sign in with the password you set from your invitation.</p>
          <form className="admin-form" onSubmit={submit} noValidate>
            <label className="form-label" htmlFor="agent-email">Email address <span aria-hidden="true">*</span></label>
            <input className="contact-input" id="agent-email" name="email" type="email" autoComplete="username" inputMode="email"
              required maxLength={254} disabled={submitting} data-testid="input-agent-email" />
            <PasswordField name="password" label="Password" autoComplete="current-password" disabled={submitting} />
            <button className="button-primary form-submit" type="submit" disabled={submitting} data-testid="button-agent-login">
              {submitting ? 'Signing you in…' : 'Sign in'} <ArrowUpRight size={17} aria-hidden="true" />
            </button>
            <FormError>{error}</FormError>
          </form>
          <div>
            <button type="button" className="admin-back" data-testid="button-agent-forgot-password"
              onClick={() => { setError(null); setResetSent(false); setRequestingReset(true); }}>
              Forgot password?
            </button>
          </div>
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
  const [error, setError] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  const signedOut = useRef(false);

  // Checked again on return and each minute, so an ended session does not linger on screen.
  useEffect(() => {
    let current = true;
    const check = () => {
      if (document.visibilityState !== 'visible' || signedOut.current) return;
      getAgentSession(READ)
        .then((next) => { if (current) { setSession(next); setError(null); } })
        .catch((err) => {
          if (!current) return;
          if (statusOf(err) === 401) navigate(LOGIN, { replace: true });
          else setError('We could not check your session. Please try again shortly.');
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

  async function signOut() {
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

  return (
    <AgentCard busy={!session}>
      <h1 id="agent-heading"><Rainbow>{session ? `Welcome, ${session.name}` : 'One moment'}</Rainbow></h1>
      {session ? (
        <>
          <p className="admin-lede" data-testid="text-agent-welcome">You are signed in to the HABLAR agent portal. There is nothing else to do here yet.</p>
          <button type="button" className="button-primary form-submit admin-logout" onClick={() => { void signOut(); }} disabled={leaving} data-testid="button-agent-logout">
            {leaving ? 'Signing out…' : 'Sign out'}
          </button>
        </>
      ) : !error && <p className="admin-lede" role="status">Checking your session…</p>}
      <FormError>{error}</FormError>
    </AgentCard>
  );
}
