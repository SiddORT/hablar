import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  changeMyEmail, changeMyMobile, chooseMyIssues, getMyProfile, requestMyEmailCode, requestMyMobileCode,
  updateMyProfile, type AgentInput, type MyProfile,
} from '@workspace/api-client-react';
import { AgentForm, formatMobile, fullMobile, mobileProblem } from '@/components/agent-form';
import { CodeInput, holdCodeStatus, isCodeRejection, type CodeStatus } from '@/components/code-input';
import { playCodeResult } from '@/components/code-result';
import { CountryPicker } from '@/components/country-picker';
import { Rainbow } from '@/components/rainbow-text';
import '@/components/training/training.css';

const WRITE = { headers: { 'X-Hablar-Intent': 'agent' }, credentials: 'same-origin' as const };
const READ = { credentials: 'same-origin' as const };

const statusOf = (error: unknown) => (error as { status?: number } | null)?.status;

function problem(error: unknown, fallback: string) {
  const status = statusOf(error);
  const detail = (error as { data?: { detail?: unknown } } | null)?.data?.detail;
  if (status && [409, 422, 429, 503].includes(status) && typeof detail === 'string') return detail;
  if (status === 429) return 'Too many attempts. Please wait a little before trying again.';
  if (error instanceof TypeError) return 'The connection was interrupted. Please check it and try again.';
  return fallback;
}

type Common = { profile: MyProfile; onSaved: (next: MyProfile) => void; onSignedOut: () => void };

/** Changes the email address or mobile number, saved only once its emailed code is entered. */
function ContactChange({ kind, profile, onSaved, onSignedOut }: Common & { kind: 'email' | 'mobile' }) {
  const email = kind === 'email';
  const [editing, setEditing] = useState(false);
  const [address, setAddress] = useState('');
  const [mobileCountry, setMobileCountry] = useState(profile.mobileCountry || 'in');
  const [mobile, setMobile] = useState('');
  const [sent, setSent] = useState<{ minutes: number } | null>(null);
  const [code, setCode] = useState('');
  const [codeStatus, setCodeStatus] = useState<CodeStatus>('idle');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [resendAt, setResendAt] = useState(0);
  const [wait, setWait] = useState(0);
  const working = useRef(false);
  const name = email ? 'email address' : 'mobile number';
  const current = email ? profile.email : formatMobile(profile.mobile, profile.mobileCountry);

  useEffect(() => {
    const tick = () => setWait(Math.max(0, Math.ceil((resendAt - Date.now()) / 1000)));
    tick();
    if (resendAt <= Date.now()) return;
    const timer = window.setInterval(tick, 500);
    return () => window.clearInterval(timer);
  }, [resendAt]);

  const emailValue = () => ({ email: address.trim().toLowerCase() });
  const mobileValue = () => ({ mobileCountry, mobile: fullMobile(mobile, mobileCountry) });

  function close() {
    setEditing(false); setSent(null); setCode(''); setError(null); setAddress(''); setMobile('');
  }

  async function send(resending = false) {
    if (working.current) return;
    const invalid = email
      ? (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address.trim()) ? null : 'Enter a valid email address.')
      : mobileProblem(mobile, mobileCountry);
    if (invalid) { setError(invalid); return; }
    working.current = true; setBusy(true); setError(null); setNotice('');
    try {
      const result = email ? await requestMyEmailCode(emailValue(), WRITE) : await requestMyMobileCode(mobileValue(), WRITE);
      setSent({ minutes: result.expiresInMinutes });
      setCode('');
      setResendAt(Date.now() + result.resendAfterSeconds * 1000);
      if (resending) setNotice('A new code has been emailed. Earlier codes no longer work.');
    } catch (err) {
      if (statusOf(err) === 401) { onSignedOut(); return; }
      const retry = Number((err as { headers?: Headers }).headers?.get('Retry-After'));
      if (statusOf(err) === 429 && retry > 0 && retry <= 60) setResendAt(Date.now() + retry * 1000);
      setError(problem(err, 'We could not send a code just now. Please try again.'));
    } finally {
      working.current = false; setBusy(false);
    }
  }

  async function confirm(entered = code) {
    if (working.current) return;
    if (!/^\d{6}$/.test(entered)) { setError('Enter the six-digit code from the email.'); return; }
    working.current = true; setBusy(true); setError(null); setNotice(''); setCodeStatus('checking');
    try {
      const next = email
        ? await changeMyEmail({ ...emailValue(), code: entered }, WRITE)
        : await changeMyMobile({ ...mobileValue(), code: entered }, WRITE);
      setCodeStatus('correct');
      await holdCodeStatus();
      playCodeResult('success');
      close();
      setNotice(email ? 'Your email address has been changed. Use it next time you sign in.' : 'Your mobile number has been saved.');
      onSaved(next);
    } catch (err) {
      if (statusOf(err) === 401) { onSignedOut(); return; }
      const message = problem(err, 'Your change could not be saved. Please try again.');
      setError(message);
      if (isCodeRejection(message)) {
        setCodeStatus('wrong');
        await holdCodeStatus();
        playCodeResult('error');
        setCode('');
      }
    } finally {
      setCodeStatus('idle');
      working.current = false; setBusy(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void (sent ? confirm() : send());
  }

  const id = `profile-${kind}`;
  return (
    <section className="ap-card" aria-labelledby={`${id}-heading`} data-testid={`section-profile-${kind}`}>
      <h2 id={`${id}-heading`}><Rainbow>{email ? 'Email address' : 'Mobile number'}</Rainbow></h2>
      <p className="ap-current" data-testid={`text-profile-${kind}`}>{current}</p>
      {notice && <p className="ap-note" role="status" data-testid={`status-profile-${kind}`}>{notice}</p>}
      {!editing ? (
        <button type="button" className="tr-button" data-testid={`button-profile-${kind}-change`}
          onClick={() => { setEditing(true); setNotice(''); }}>
          Change {name}
        </button>
      ) : (
        <form className="agent-form ap-change-form" onSubmit={submit} noValidate>
          {sent ? (
            <div className="agent-field">
              <p className="ap-note" role="status" data-testid={`text-profile-${kind}-sent`}>
                {email
                  ? `We emailed a six-digit code to ${address.trim().toLowerCase()}.`
                  : `We emailed a six-digit code to your email address, ${profile.email}.`} It works for {sent.minutes} minutes.
              </p>
              <label htmlFor={`${id}-code`}>Six-digit code</label>
              <CodeInput id={`${id}-code`} required autoFocus value={code} status={codeStatus} busy={busy}
                aria-invalid={codeStatus === 'wrong'} onChange={setCode} onComplete={(entered) => { void confirm(entered); }}
                data-testid={`input-profile-${kind}-code`} />
            </div>
          ) : (
            <>
              <p className="ap-note">
                {email
                  ? 'We will email a code to the new address to confirm it.'
                  : `We will email a code to ${profile.email} to confirm the change. Nothing is sent by text message.`}
              </p>
              <div className="agent-field">
                <label htmlFor={id}>New {name}</label>
                {email ? (
                  <input id={id} className="agent-input" type="email" autoComplete="email" maxLength={254} autoFocus required
                    value={address} disabled={busy} onChange={(event) => { setAddress(event.target.value); setError(null); }}
                    data-testid={`input-profile-${kind}`} />
                ) : (
                  <div className="agent-phone">
                    <CountryPicker value={mobileCountry} onChange={setMobileCountry} />
                    <input id={id} className="agent-input" type="tel" autoComplete="tel-national" maxLength={24} autoFocus required
                      value={mobile} disabled={busy} onChange={(event) => { setMobile(event.target.value); setError(null); }}
                      data-testid={`input-profile-${kind}`} />
                  </div>
                )}
              </div>
            </>
          )}
          {error && <p className="form-status form-status--error" role="alert" data-testid={`text-profile-${kind}-error`}>{error}</p>}
          <div className="ap-actions">
            <button type="submit" className="tr-button tr-button--primary" disabled={busy || (!sent && wait > 0)}
              data-testid={`button-profile-${kind}-submit`}>
              {busy ? 'Please wait…' : sent && error && code.length === 6 ? 'Try again'
                : sent ? 'Confirm' : wait > 0 ? `Send code in ${wait}s` : 'Send code'}
            </button>
            {sent && (
              <button type="button" className="tr-button" disabled={busy || wait > 0} onClick={() => { void send(true); }}
                data-testid={`button-profile-${kind}-resend`}>
                {wait > 0 ? `Send a new code in ${wait}s` : 'Send a new code'}
              </button>
            )}
            <button type="button" className="tr-button" disabled={busy} onClick={close} data-testid={`button-profile-${kind}-cancel`}>Cancel</button>
          </div>
        </form>
      )}
    </section>
  );
}

function IssueChoices({ profile, onSaved, onSignedOut, reload }: Common & { reload: () => void }) {
  const [chosen, setChosen] = useState<string[]>(profile.issueIds);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  // What the server holds wins after each save or reload.
  const held = profile.issueIds.join();
  useEffect(() => { setChosen(held ? held.split(',') : []); }, [held]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setError(null); setSaved(false);
    try {
      const offered = new Set(profile.issues.map((issue) => issue.id));
      onSaved(await chooseMyIssues({ issueIds: chosen.filter((id) => offered.has(id)) }, WRITE));
      setSaved(true);
    } catch (err) {
      if (statusOf(err) === 401) { onSignedOut(); return; }
      setError(problem(err, 'Your choices could not be saved. Please try again.'));
      if (statusOf(err) === 422) reload();
    } finally {
      setBusy(false);
    }
  }

  function toggle(id: string, on: boolean) {
    setSaved(false); setError(null);
    setChosen((current) => (on ? [...current, id] : current.filter((item) => item !== id)));
  }

  return (
    <section className="ap-card" aria-labelledby="profile-issues-heading" data-testid="section-profile-issues">
      <h2 id="profile-issues-heading"><Rainbow>Issues you want to take calls for</Rainbow></h2>
      {profile.unavailableIssueCount > 0 && (
        <p className="ap-note" role="status" data-testid="status-profile-issues-unavailable">
          {profile.unavailableIssueCount === 1
            ? 'One previously selected issue is no longer active and has been removed from your choices.'
            : `${profile.unavailableIssueCount} previously selected issues are no longer active and have been removed from your choices.`}{' '}
          Save your updated choices to clear this notice.
        </p>
      )}
      <form onSubmit={save}>
        {!profile.issues.length ? (
          <p className="ap-note" data-testid="text-profile-no-issues">There are no issues to choose from yet.</p>
        ) : (
          <fieldset className="aw-choices ap-issues" disabled={busy}>
            <legend className="ap-note">Choose one or more.</legend>
            {profile.issues.map((issue) => (
              <label className="aw-choice" key={issue.id}>
                <input type="checkbox" checked={chosen.includes(issue.id)} onChange={(event) => toggle(issue.id, event.target.checked)}
                  data-testid={`checkbox-profile-issue-${issue.id}`} />
                <span>{issue.name}{issue.description && <small>{issue.description}</small>}</span>
              </label>
            ))}
          </fieldset>
        )}
        {error && <p className="form-status form-status--error" role="alert">{error}</p>}
        {saved && <p className="form-status form-status--success" role="status" data-testid="status-profile-issues">Your choices have been saved.</p>}
        <div className="ap-actions">
          <button type="submit" className="tr-button tr-button--primary" disabled={busy} data-testid="button-profile-issues-save">
            {busy ? 'Saving…' : error ? 'Try saving again' : 'Save choices'}
          </button>
          <button type="button" className="tr-button" disabled={busy || !chosen.length} data-testid="button-profile-issues-clear"
            onClick={() => { setChosen([]); setError(null); setSaved(false); }}>
            Clear selection
          </button>
        </div>
      </form>
    </section>
  );
}

export function AgentProfile({ onSignedOut, onRenamed }: { onSignedOut: () => void; onRenamed: (name: string) => void }) {
  const [profile, setProfile] = useState<MyProfile | null>(null);
  const [failed, setFailed] = useState(false);
  const [saved, setSaved] = useState(false);
  const signedOut = useRef(onSignedOut);
  signedOut.current = onSignedOut;

  const load = useCallback(() => {
    setFailed(false);
    getMyProfile(READ)
      .then(setProfile)
      .catch((err) => { if (statusOf(err) === 401) signedOut.current(); else setFailed(true); });
  }, []);
  useEffect(load, [load]);

  async function saveDetails(input: AgentInput) {
    setSaved(false);
    // Email and mobile are changed separately, each with its own code.
    const { email: _email, mobile: _mobile, mobileCountry: _mobileCountry, ...details } = input;
    try {
      const next = await updateMyProfile({ ...details, about: details.about ?? '' }, WRITE);
      setProfile(next);
      onRenamed(next.name);
      setSaved(true);
      return null;
    } catch (err) {
      if (statusOf(err) === 401) { signedOut.current(); return null; }
      return problem(err, 'Your details could not be saved. Please try again.');
    }
  }

  return (
    <div className="ap-me">
      <h1 id="agent-heading"><Rainbow>My profile</Rainbow></h1>
      {failed && (
        <p className="ap-note" role="alert">
          We could not load your profile. <button type="button" className="tr-button" onClick={load}>Try again</button>
        </p>
      )}
      {!profile && !failed && <p className="ap-note" role="status">Loading your profile…</p>}
      {profile && (
        <div className="ap-me-grid">
          <section className="ap-card ap-card--details" aria-labelledby="profile-details-heading">
            <h2 id="profile-details-heading"><Rainbow>Your details</Rainbow></h2>
            <AgentForm agent={profile} hideContact onSubmit={saveDetails}
              actions={(saving) => (
                <button type="submit" className="tr-button tr-button--primary" disabled={saving} data-testid="button-profile-save">
                  {saving ? 'Saving…' : 'Save details'}
                </button>
              )} />
            {saved && <p className="form-status form-status--success" role="status" data-testid="status-profile-saved">Your details have been saved.</p>}
          </section>
          <div className="ap-me-side">
            <ContactChange kind="email" profile={profile} onSaved={setProfile} onSignedOut={onSignedOut} />
            {/* A code for the mobile number went to the old email, so a new email starts this again. */}
            <ContactChange key={profile.email} kind="mobile" profile={profile} onSaved={setProfile} onSignedOut={onSignedOut} />
            <IssueChoices profile={profile} onSaved={setProfile} onSignedOut={onSignedOut} reload={load} />
          </div>
        </div>
      )}
    </div>
  );
}
