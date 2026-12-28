import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'wouter';
import {
  getListenerLanguages, registerListener, sendListenerCode, ListenerGender,
  type ListenerInput, type ListenerLanguageList,
} from '@workspace/api-client-react';
import { ArrowLeft, ArrowRight, ArrowUpRight } from 'lucide-react';
import { ageFrom, dialCode, today } from '@/components/agent-form';
import { BrandLogo } from '@/components/brand-logo';
import { CodeInput, holdCodeStatus, isCodeRejection, type CodeStatus } from '@/components/code-input';
import { playCodeResult } from '@/components/code-result';
import { NewPasswordFields } from '@/components/new-password-fields';
import { CountryPicker } from '@/components/country-picker';
import { FormStepHeading, useFormSteps } from '@/components/form-steps';
import { PortalShell } from '@/components/portal-shell';
import { Rainbow } from '@/components/rainbow-text';
import { ThemedSelect } from '@/components/themed-select';
import { WelcomeCelebration } from '@/components/welcome-celebration';
import { passwordProblem } from '@/lib/password';
import listeningArt from '@/assets/caller-phone-call.webp';
import '@/components/agent-form.css';

// Mirrors MINIMUM_AGE in the API, which enforces it.
const MINIMUM_AGE = 18;
const AGE_RULE = `Callers must be at least ${MINIMUM_AGE} years old.`;
const GENDERS = Object.values(ListenerGender).map((value) => ({ value, label: value }));
const STEPS = ['About you', 'Language & password'];

type Field = 'firstName' | 'lastName' | 'email' | 'mobile' | 'gender' | 'dateOfBirth' | 'languageId' | 'password' | 'confirmPassword' | 'consent' | 'code';
type Problem = { field: Field | ''; message: string };
type Languages = ListenerLanguageList['items'] | 'loading' | 'error';

type Failure = { status?: number; data?: { detail?: unknown }; headers?: Headers };
const LANGUAGE_RETRY_DELAYS = [350, 900] as const;

function explain(error: unknown, fallback: string) {
  const { status, data } = error as Failure;
  if ((status === 409 || status === 422 || status === 429 || status === 503) && typeof data?.detail === 'string') return data.detail;
  if (status === 429) return 'Too many attempts. Please wait a little before trying again.';
  if (error instanceof TypeError) return 'The connection was interrupted, so we could not confirm that. Please try again.';
  return fallback;
}

export default function ListenerRegisterPage() {
  const [values, setValues] = useState({
    firstName: '', lastName: '', mobileCountry: 'in', mobile: '', email: '',
    gender: '', dateOfBirth: '', languageId: '',
  });
  const [consent, setConsent] = useState(false);
  const [passwords, setPasswords] = useState({ password: '', confirmPassword: '' });
  const [coins, setCoins] = useState(0);
  const [languages, setLanguages] = useState<Languages>('loading');
  const [stage, setStage] = useState<'details' | 'code' | 'done'>('details');
  const [code, setCode] = useState('');
  const [codeStatus, setCodeStatus] = useState<CodeStatus>('idle');
  /** The address a usable code was last sent to. */
  const [sentTo, setSentTo] = useState('');
  const [minutes, setMinutes] = useState(10);
  const [resendAt, setResendAt] = useState(0);
  const [wait, setWait] = useState(0);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [notice, setNotice] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState<'' | 'send' | 'verify'>('');
  const pending = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const moved = useRef(false);

  const loadLanguages = useCallback(async () => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const { items } = await getListenerLanguages();
        setLanguages(items);
        return items;
      } catch (error) {
        const { status } = error as Failure;
        const temporary = error instanceof TypeError || (status !== undefined && status >= 500);
        const delay = LANGUAGE_RETRY_DELAYS[attempt];
        if (temporary && delay !== undefined) {
          await new Promise((resolve) => window.setTimeout(resolve, delay));
          continue;
        }
        setLanguages((current) => (Array.isArray(current) ? current : 'error'));
        return null;
      }
    }
  }, []);
  useEffect(() => { void loadLanguages(); }, [loadLanguages]);

  useEffect(() => {
    const tick = () => setWait(Math.max(0, Math.ceil((resendAt - Date.now()) / 1000)));
    tick();
    if (resendAt <= Date.now()) return;
    const timer = window.setInterval(tick, 500);
    return () => window.clearInterval(timer);
  }, [resendAt]);

  useEffect(() => {
    // Not on first load: only when the applicant moves between stages.
    if (!moved.current) return;
    heading.current?.focus();
    heading.current?.scrollIntoView({ block: 'nearest' });
  }, [stage]);

  // Declared after the stage effect, so a field to be fixed takes focus from the heading.
  const { step, stepHeading, goTo, back, showField } = useFormSteps({
    stateName: 'callerRegistrationKey',
    focusField: (name) => document.getElementById(`listener-${name}`)?.focus(),
  });

  // The browser's Back button leaves the code screen for the form, which is kept as it was.
  useEffect(() => {
    const leaveCode = () => {
      setStage((current) => (current === 'code' ? 'details' : current));
      // A message about the code belongs to the screen being left.
      setProblem((current) => (current?.field === 'code' ? null : current));
    };
    window.addEventListener('popstate', leaveCode);
    return () => window.removeEventListener('popstate', leaveCode);
  }, []);

  function go(next: typeof stage) {
    moved.current = true;
    setStage(next);
  }

  function set(field: keyof typeof values, value: string) {
    setValues((current) => ({ ...current, [field]: value }));
    setProblem(null);
  }

  function mobileNumber() {
    const typed = values.mobile.trim();
    if (!typed) return '';
    const digits = typed.replace(/\D/g, '');
    return typed.startsWith('+') ? `+${digits}` : `+${dialCode(values.mobileCountry)}${digits}`;
  }

  const input = (): ListenerInput => ({
    firstName: values.firstName.trim(), lastName: values.lastName.trim(), email: values.email.trim().toLowerCase(),
    mobileCountry: values.mobileCountry, mobile: mobileNumber(),
    gender: values.gender as ListenerInput['gender'], dateOfBirth: values.dateOfBirth,
    languageId: values.languageId, consent: true,
  });

  const found = (field: Field, message: string): Problem => ({ field, message });

  /** Step 1: about the caller. */
  function aboutProblem(): Problem | null {
    if (!values.firstName.trim()) return found('firstName', 'Enter your first name.');
    if (!values.lastName.trim()) return found('lastName', 'Enter your last name.');
    const typed = values.mobile.trim();
    if (typed) {
      const dial = dialCode(values.mobileCountry);
      const mobile = mobileNumber();
      if (!/^[\d\s().+-]+$/.test(typed) || !/^\+[1-9]\d{7,14}$/.test(mobile) || !mobile.startsWith(`+${dial}`)) {
        return found('mobile', 'Enter a valid mobile number for the chosen country code, or leave it blank.');
      }
      if (dial === '91' && mobile.length !== 13) return found('mobile', 'Enter a 10-digit Indian mobile number, or leave it blank.');
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email.trim())) return found('email', 'Enter a valid email address.');
    if (!values.gender) return found('gender', 'Choose your gender.');
    const age = ageFrom(values.dateOfBirth);
    if (age === null) return found('dateOfBirth', 'Enter a valid date of birth.');
    if (age < MINIMUM_AGE) return found('dateOfBirth', AGE_RULE);
    return null;
  }

  /** Step 2: language, password and consent. */
  function accountProblem(): Problem | null {
    if (!values.languageId) return found('languageId', 'Choose your language preference.');
    const weak = passwordProblem(passwords.password);
    if (weak) return found('password', weak);
    if (passwords.password !== passwords.confirmPassword) return found('confirmPassword', 'The two passwords do not match.');
    if (!consent) return found('consent', 'Please tick the box to give your consent.');
    return null;
  }

  function reject(problem: Problem, onStep: number) {
    setProblem(problem);
    if (problem.field) showField(problem.field, onStep);
  }

  /** The step 1 field a server refusal is about, if any. */
  function refusedField(status: number | undefined, message: string): Field | '' {
    if (status === 409) return /mobile number/i.test(message) ? 'mobile' : 'email';
    if (status === 422 && /mobile number/i.test(message)) return 'mobile';
    if (status === 422 && /valid email address/i.test(message)) return 'email';
    return status === 422 && /(years old|date of birth)/i.test(message) ? 'dateOfBirth' : '';
  }

  /** A language can be withdrawn while the form is open. */
  async function languageWithdrawn() {
    const items = await loadLanguages();
    if (!items || items.some((item) => item.id === values.languageId)) return false;
    setValues((current) => ({ ...current, languageId: '' }));
    return true;
  }

  async function send(resending: boolean) {
    if (pending.current) return;
    pending.current = true; setBusy('send'); setProblem(null); setNotice('');
    const details = input();
    try {
      const sent = await sendListenerCode(details);
      setSentTo(details.email);
      setMinutes(sent.expiresInMinutes);
      setResendAt(Date.now() + sent.resendAfterSeconds * 1000);
      setCode('');
      if (resending) setNotice('We have emailed you a new code. Earlier codes no longer work.');
      else go('code');
    } catch (error) {
      const { status, headers } = error as Failure;
      const retry = Number(headers?.get('Retry-After'));
      if (status === 429 && retry > 0) setResendAt(Date.now() + retry * 1000);
      if (status === 422 && await languageWithdrawn()) go('details');
      const message = explain(error, 'The code could not be sent. Please try again.');
      const field = refusedField(status, message);
      if (field) go('details');
      reject({ field, message }, 1);
    } finally {
      pending.current = false; setBusy('');
    }
  }

  function submitDetails() {
    const about = aboutProblem();
    if (about) return reject(about, 1);
    const account = accountProblem();
    if (account) return reject(account, 2);
    setProblem(null);
    // A code just sent to this address still works, so there is nothing new to send.
    if (wait > 0 && input().email === sentTo) return go('code');
    void send(false);
  }

  function next() {
    const about = aboutProblem();
    if (about) return reject(about, 1);
    setProblem(null);
    goTo(2);
  }

  async function verify(entered = code) {
    if (pending.current) return;
    if (!/^\d{6}$/.test(entered)) {
      setProblem({ field: 'code', message: 'Enter the six-digit code from the email.' });
      document.getElementById('listener-code')?.focus();
      return;
    }
    pending.current = true; setBusy('verify'); setProblem(null); setNotice(''); setCodeStatus('checking');
    try {
      const result = await registerListener({ ...input(), code: entered, password: passwords.password });
      setCoins(result.signupCoins);
      setConfirmation(result.signupCoins > 0
        ? `${result.message} ${result.signupCoins} HABLAR ${result.signupCoins === 1 ? 'coin has' : 'coins have'} been added to your wallet.`
        : result.message);
      setCodeStatus('correct');
      await holdCodeStatus();
      playCodeResult('success');
      go('done');
    } catch (error) {
      const { status } = error as Failure;
      const message = explain(error, 'Your registration could not be saved. Please try again.');
      if (status === 409) {
        // The code is used up: go back so the details can be changed.
        setSentTo(''); setCode(''); setResendAt(0);
        go('details');
      } else if (status === 422 && await languageWithdrawn()) {
        go('details');
      }
      const wrongCode = status === 422 && isCodeRejection(message);
      const field = refusedField(status, message);
      if (field) go('details');
      if (field) reject({ field, message }, 1);
      else setProblem({ field: wrongCode ? 'code' : '', message });
      if (wrongCode) {
        setCodeStatus('wrong');
        await holdCodeStatus();
        playCodeResult('error');
        setCode('');
      }
    } finally {
      pending.current = false; setBusy(''); setCodeStatus('idle');
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (stage === 'code') void verify();
    // Enter and the Next button both land here on step 1.
    else if (step === 1) next();
    else submitDetails();
  }

  const attributes = (name: Field) => ({
    id: `listener-${name}`,
    'data-testid': `input-listener-${name}`,
    'aria-invalid': problem?.field === name,
    'aria-describedby': problem?.field === name ? 'listener-form-error' : undefined,
  });
  const typed = (name: 'firstName' | 'lastName' | 'email' | 'mobile' | 'dateOfBirth') => ({
    ...attributes(name), name, className: 'agent-input', value: values[name],
    onChange: (event: { target: { value: string } }) => set(name, event.target.value),
  });

  const age = ageFrom(values.dateOfBirth);
  const unavailable = Array.isArray(languages) && languages.length === 0;
  const title = stage === 'done' ? `Congratulations, ${values.firstName.trim()}!` : stage === 'code' ? 'Check your email' : 'Register as a caller';
  const error = problem && (
    <p id="listener-form-error" className="form-status form-status--error agent-field--wide" role="alert" data-testid="text-listener-form-error">{problem.message}</p>
  );

  return (
    <PortalShell labelledBy="listener-register-heading" register>
      <div className="register-split register-split--registration">
        <div className="register-art">
          <img className="register-art__image register-art__image--phone" src={listeningArt} alt="Illustration of a person seen from behind, talking on a phone in a yellow armchair by an arched sunset window, with speech bubbles, plants and a steaming cup on a small table" width={900} height={1200} />
          <Link href="/" className="register-logo" aria-label="HABLAR home" data-testid="link-home">
            <BrandLogo src={`${import.meta.env.BASE_URL}brand/hablar-logo-transparent.png`} alt="HABLAR — Your safe space to express" />
          </Link>
        </div>
        <div className="agent-card listener-card">
          <div className="register-intro">
            <span className="section-kicker">Callers</span>
            <h1 id="listener-register-heading" ref={heading} tabIndex={-1}><Rainbow>{title}</Rainbow></h1>
            {stage === 'details' && !unavailable && <p className="listener-intro">Tell us about yourself. Every field is needed unless marked optional.</p>}
            {stage === 'code' && <p data-testid="text-listener-sent">We emailed a six-digit code to <strong>{sentTo}</strong>. It works for {minutes} minutes. Check your spam folder if you cannot see it.</p>}
          </div>

          {stage === 'done' ? (
            <WelcomeCelebration coins={coins}>
              <p data-testid="text-listener-confirmation">{confirmation}</p>
              <Link href="/portals/caller-login" className="agent-back" data-testid="link-caller-sign-in">
                Sign in <ArrowUpRight size={16} aria-hidden="true" />
              </Link>
            </WelcomeCelebration>
          ) : languages === 'loading' ? (
            <p className="agent-hint" role="status">Loading the form…</p>
          ) : languages === 'error' ? (
            <div role="alert">
              <p className="form-status form-status--error">We could not load the form. Please try again.</p>
              <button type="button" className="agent-back" onClick={() => { setLanguages('loading'); void loadLanguages(); }} data-testid="button-listener-retry">Try again</button>
            </div>
          ) : unavailable && stage === 'details' ? (
            <p className="form-status form-status--error" role="status" data-testid="text-listener-unavailable">Caller registration is unavailable right now. Please check back later.</p>
          ) : (
            <form className="agent-form agent-form--stepped listener-form" onSubmit={submit} noValidate>
              {stage === 'details' ? (
                <>
                  <FormStepHeading step={step} names={STEPS} headingRef={stepHeading} testId="text-listener-step" />
                  {step === 1 && <>
                  <div className="agent-field listener-field--half">
                    <label htmlFor="listener-firstName">First name</label>
                    <input {...typed('firstName')} maxLength={100} autoComplete="given-name" required />
                  </div>
                  <div className="agent-field listener-field--half">
                    <label htmlFor="listener-lastName">Last name</label>
                    <input {...typed('lastName')} maxLength={100} autoComplete="family-name" required />
                  </div>
                  <div className="agent-field agent-field--wide">
                    <label htmlFor="listener-mobile">Mobile number <span>(optional)</span></label>
                    <div className="agent-phone">
                      <CountryPicker value={values.mobileCountry} onChange={(iso2) => set('mobileCountry', iso2)} />
                      <input {...typed('mobile')} type="tel" maxLength={16} autoComplete="tel-national" />
                    </div>
                  </div>
                  <div className="agent-field listener-field--email">
                    <label htmlFor="listener-email">Email</label>
                    <input {...typed('email')} type="email" maxLength={254} autoComplete="email" required />
                  </div>
                  <div className="agent-field listener-field--gender">
                    <label htmlFor="listener-gender">Gender</label>
                    <ThemedSelect {...attributes('gender')} value={values.gender} options={GENDERS} placeholder="Choose one" onChange={(value) => set('gender', value)} />
                  </div>
                  <div className="agent-field agent-field--dob">
                    <label htmlFor="listener-dateOfBirth">Date of birth</label>
                    <input {...typed('dateOfBirth')} type="date" min="1900-01-01" max={today()} autoComplete="bday" required />
                  </div>
                  <div className="agent-field agent-field--age">
                    <label htmlFor="listener-age">Age</label>
                    <input id="listener-age" className="agent-input" value={age ?? ''} readOnly data-testid="input-listener-age" />
                  </div>
                  <p className={`agent-hint listener-age-rule${age !== null && age < MINIMUM_AGE ? ' is-error' : ''}`} data-testid="text-listener-age-rule">{AGE_RULE}</p>
                  </>}
                  {step === 2 && <>
                  <div className="agent-field agent-field--wide">
                    <label htmlFor="listener-languageId">Language preference</label>
                    <ThemedSelect {...attributes('languageId')} value={values.languageId} placeholder="Choose a language"
                      options={languages.map((item) => ({ value: item.id, label: item.name }))} onChange={(value) => set('languageId', value)} />
                  </div>
                  <NewPasswordFields prefix="listener" ruleFirst values={passwords} invalid={problem?.field} errorId="listener-form-error"
                    onChange={(next) => { setPasswords(next); setProblem(null); }} />
                  <label className="consent agent-consent agent-field--wide">
                    <input type="checkbox" name="consent" id="listener-consent" checked={consent} required data-testid="input-listener-consent"
                      aria-invalid={problem?.field === 'consent'} aria-describedby={problem?.field === 'consent' ? 'listener-form-error' : undefined}
                      onChange={(event) => { setConsent(event.target.checked); setProblem(null); }} />
                    <span>I have read the <a href={`${import.meta.env.BASE_URL}privacy#caller-registration`} target="_blank" rel="noreferrer">Privacy Policy</a> and consent to HABLAR processing my personal details to register me as a caller, under India&apos;s DPDP Act and the GDPR where applicable.</span>
                  </label>
                  </>}
                  {error}
                  <div className="agent-actions agent-field--wide">
                    {step === 1 ? (
                      <button key="next" type="submit" className="button-primary" data-testid="button-listener-next">
                        Next <ArrowRight size={17} aria-hidden="true" />
                      </button>
                    ) : (
                      <>
                        {/* A message from the server stays, so the caller can see what to fix. */}
                        <button key="previous" type="button" className="agent-back" disabled={!!busy} data-testid="button-listener-previous"
                          onClick={() => { setProblem((current) => (current?.field ? null : current)); back(); }}>
                          <ArrowLeft size={16} aria-hidden="true" /> Back
                        </button>
                        <button key="send" type="submit" className="button-primary" disabled={!!busy} data-testid="button-listener-send">
                          {busy ? 'Sending…' : 'Email me a code'} <ArrowUpRight size={17} aria-hidden="true" />
                        </button>
                      </>
                    )}
                  </div>
                </>
              ) : (
                <>
                  <div className="agent-field agent-field--wide">
                    <label htmlFor="listener-code">Verification code</label>
                    <CodeInput {...attributes('code')} required value={code} status={codeStatus} busy={!!busy}
                      onChange={(next) => { setCode(next); setProblem(null); }} onComplete={(entered) => { void verify(entered); }} />
                  </div>
                  {error}
                  <p className="agent-hint agent-field--wide" role="status" data-testid="text-listener-notice">{notice}</p>
                  <div className="agent-actions agent-field--wide">
                    <button type="button" className="agent-back" onClick={() => { setProblem(null); setNotice(''); go('details'); }} disabled={!!busy} data-testid="button-listener-back">
                      <ArrowLeft size={16} aria-hidden="true" /> Change details
                    </button>
                    <button type="submit" className="button-primary" disabled={!!busy} data-testid="button-listener-verify">
                      {busy === 'verify' ? 'Checking…' : 'Verify and register'} <ArrowUpRight size={17} aria-hidden="true" />
                    </button>
                  </div>
                  <button type="button" className="agent-back agent-field--wide" onClick={() => void send(true)} disabled={!!busy || wait > 0} data-testid="button-listener-resend">
                    {busy === 'send' ? 'Sending…' : wait > 0 ? `Send a new code in ${wait}s` : 'Send a new code'}
                  </button>
                </>
              )}
            </form>
          )}
          <Link href="/portals" className="admin-back" data-testid="link-back-portals">
            <ArrowLeft size={16} aria-hidden="true" /> All portals
          </Link>
        </div>
      </div>
    </PortalShell>
  );
}
