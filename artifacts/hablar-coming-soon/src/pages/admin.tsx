import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'wouter';
import { useQueryClient } from '@tanstack/react-query';
import { adminLogin, adminLogout, getAdminSession, type AdminSession } from '@workspace/api-client-react';
import { ArrowLeft, ArrowUpRight, Check, Eye, EyeOff, LogOut } from 'lucide-react';
import { PortalShell } from '@/components/portal-shell';
import { BrandLogo } from '@/components/brand-logo';

const WRITE_OPTIONS = { headers: { 'X-Hablar-Intent': 'admin' }, credentials: 'same-origin' as const };
const READ_OPTIONS = { credentials: 'same-origin' as const };
const POLL_MS = 60_000;
const CHANNEL = 'hablar-admin-session';

type Phase = 'checking' | 'signed-out' | 'signed-in';

function statusOf(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : undefined;
}

function isLive(session: AdminSession | null | undefined): session is AdminSession {
  if (!session?.authenticated) return false;
  const now = Date.now();
  return Date.parse(session.idleExpiresAt) > now && Date.parse(session.absoluteExpiresAt) > now;
}

export default function AdminPage() {
  const queryClient = useQueryClient();
  const [phase, setPhase] = useState<Phase>('checking');
  const [session, setSession] = useState<AdminSession | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const channelRef = useRef<BroadcastChannel | null>(null);
  const expiryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const generation = useRef(0);

  const clearPrivate = useCallback((message: string | null) => {
    generation.current += 1;
    clearTimeout(expiryTimer.current);
    setSession(null);
    setPhase('signed-out');
    setNotice(message);
    queryClient.removeQueries({ queryKey: ['/api/auth/session'] });
  }, [queryClient]);

  const accept = useCallback((next: AdminSession) => {
    if (!isLive(next)) {
      clearPrivate('Your session has ended. Please sign in again.');
      return;
    }
    setSession(next);
    setPhase('signed-in');
    clearTimeout(expiryTimer.current);
    const deadline = Math.min(Date.parse(next.idleExpiresAt), Date.parse(next.absoluteExpiresAt));
    expiryTimer.current = setTimeout(
      () => clearPrivate('Your session has ended. Please sign in again.'),
      Math.max(0, Math.min(deadline - Date.now(), 2_147_000_000)),
    );
  }, [clearPrivate]);

  const readSession = useCallback(async (initial = false) => {
    const current = generation.current;
    try {
      const next = await getAdminSession(READ_OPTIONS);
      if (generation.current !== current) return;
      accept(next);
      if (initial && !isLive(next)) setNotice(null);
    } catch (err) {
      if (generation.current !== current) return;
      const status = statusOf(err);
      if (status === 401 || status === 403) {
        clearPrivate(initial ? null : 'You were signed out. Please sign in again.');
      } else if (initial) {
        setPhase('signed-out');
      }
    }
  }, [accept, clearPrivate]);

  const readRef = useRef(readSession);
  readRef.current = readSession;
  const clearRef = useRef(clearPrivate);
  clearRef.current = clearPrivate;

  useEffect(() => {
    void readRef.current(true);
    const onFocus = () => { if (document.visibilityState === 'visible') void readRef.current(); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    let channel: BroadcastChannel | null = null;
    if ('BroadcastChannel' in window) {
      channel = new BroadcastChannel(CHANNEL);
      channel.onmessage = (event) => {
        if (event.data === 'logout') clearRef.current('You signed out in another tab.');
        if (event.data === 'login') void readRef.current();
      };
      channelRef.current = channel;
    }
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
      channel?.close();
      channelRef.current = null;
      clearTimeout(expiryTimer.current);
    };
  }, []);

  useEffect(() => {
    if (phase !== 'signed-in') return;
    const poll = setInterval(() => {
      if (document.visibilityState === 'visible') void readRef.current();
    }, POLL_MS);
    return () => clearInterval(poll);
  }, [phase]);

  useEffect(() => {
    if (phase === 'signed-in') headingRef.current?.focus();
  }, [phase]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const email = String(data.get('email') || '').trim();
    const password = String(data.get('password') || '');
    if (!email || !password) {
      setError('Please enter your email and password.');
      return;
    }
    setError(null);
    setNotice(null);
    setSubmitting(true);
    generation.current += 1;
    try {
      const next = await adminLogin({ email, password }, WRITE_OPTIONS);
      form.reset();
      accept(next);
      channelRef.current?.postMessage('login');
    } catch (err) {
      const passwordInput = form.elements.namedItem('password') as HTMLInputElement | null;
      if (passwordInput) passwordInput.value = '';
      const status = statusOf(err);
      setError(
        status === 401 || status === 403
          ? 'That email and password did not match. Please try again.'
          : status === 429
            ? 'Too many attempts. Please wait a little before trying again.'
            : err instanceof TypeError
              ? 'The connection was interrupted. Please check it and try again.'
              : 'We could not sign you in just now. Please try again.',
      );
    } finally {
      setSubmitting(false);
    }
  }

  async function logout() {
    if (loggingOut) return;
    setLoggingOut(true);
    generation.current += 1;
    let ended = false;
    try {
      await adminLogout(WRITE_OPTIONS);
      ended = true;
    } catch (err) {
      // This endpoint returns 503 only after durable revocation, for audit recovery.
      // A network failure does not prove the server received the logout.
      ended = statusOf(err) === 503;
      if (!ended) setError('We could not confirm sign out. Check your connection and try again.');
    } finally {
      if (ended) {
        channelRef.current?.postMessage('logout');
        clearPrivate('You have signed out. Take care.');
        setError(null);
      }
      setLoggingOut(false);
    }
  }

  return (
    <PortalShell labelledBy="admin-heading" admin>
      <section className="admin-card" aria-busy={phase === 'checking'}>
        <Link href="/" className="admin-card-logo" aria-label="HABLAR home">
          <BrandLogo src={`${import.meta.env.BASE_URL}brand/hablar-logo-transparent.png`} alt="HABLAR — Your safe space to express" />
        </Link>
        {phase === 'checking' && (
          <div className="admin-skeleton" role="status" aria-live="polite" data-testid="status-admin-checking">
            <span className="visually-hidden">Checking your session</span>
            <i /><i /><i /><i />
          </div>
        )}

        {phase === 'signed-out' && (
          <>
            <span className="section-kicker">Admin</span>
            <h1 id="admin-heading">Welcome back</h1>
            <p className="admin-lede">Sign in to look after the HABLAR space.</p>
            {notice && <p className="form-status admin-notice" role="status" data-testid="text-admin-notice">{notice}</p>}
            <form className="admin-form" onSubmit={submit} noValidate>
              <p className="admin-required-note">Both fields are required.</p>
              <label className="form-label" htmlFor="admin-email">Email address <span aria-hidden="true">*</span></label>
              <input className="contact-input" id="admin-email" name="email" type="email" autoComplete="username" inputMode="email" required maxLength={254} disabled={submitting} data-testid="input-admin-email" />
              <label className="form-label" htmlFor="admin-password">Password <span aria-hidden="true">*</span></label>
              <div className="admin-password-field">
                <input className="contact-input" id="admin-password" name="password" type={showPassword ? 'text' : 'password'} autoComplete="current-password" required maxLength={1024} disabled={submitting} aria-describedby={error ? 'admin-error' : undefined} data-testid="input-admin-password" />
                <button className="admin-password-toggle" type="button" onClick={() => setShowPassword((shown) => !shown)} aria-label={showPassword ? 'Hide password' : 'Show password'} aria-controls="admin-password" disabled={submitting}>
                  {showPassword ? <EyeOff size={20} aria-hidden="true" /> : <Eye size={20} aria-hidden="true" />}
                </button>
              </div>
              <button className="button-primary form-submit" type="submit" disabled={submitting} data-testid="button-admin-login">
                {submitting ? 'Signing you in…' : 'Sign in'}
                <ArrowUpRight size={17} aria-hidden="true" />
              </button>
              {error && <p id="admin-error" className="form-status form-status--error" role="alert" data-testid="text-admin-error">{error}</p>}
            </form>
            <Link href="/portals" className="admin-back" data-testid="link-back-portals">
              <ArrowLeft size={16} aria-hidden="true" /> All portals
            </Link>
          </>
        )}

        {phase === 'signed-in' && session && (
          <>
            <span className="admin-check" aria-hidden="true"><Check size={22} /></span>
            <h1 id="admin-heading" ref={headingRef} tabIndex={-1} data-testid="text-admin-signed-in">You're signed in</h1>
            <p className="admin-lede">Signed in as superadmin.</p>
            {error && <p className="form-status form-status--error" role="alert">{error}</p>}
            <button className="button-quiet admin-logout" type="button" onClick={logout} disabled={loggingOut} data-testid="button-admin-logout">
              <LogOut size={17} aria-hidden="true" />
              {loggingOut ? 'Signing out…' : 'Log out'}
            </button>
          </>
        )}
      </section>
    </PortalShell>
  );
}
