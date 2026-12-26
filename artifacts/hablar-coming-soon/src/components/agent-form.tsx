import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { getPincode, type Agent, type AgentInput } from '@workspace/api-client-react';
import { ArrowLeft, ArrowRight } from 'lucide-react';
import { CountryPicker, phoneCountries } from '@/components/country-picker';
import './agent-form.css';
import { Rainbow } from '@/components/rainbow-text';

// Mirrors MINIMUM_AGE in the API, which enforces it.
const MINIMUM_AGE = 18;
const AGE_RULE = `Agents must be at least ${MINIMUM_AGE} years old.`;
const ABOUT_LIMIT = 1000;

type Lookup = 'idle' | 'loading' | 'found' | 'notfound' | 'unavailable';
type Invalid = { field: string; message: string };

const dialCode = (iso2: string) => phoneCountries.find((country) => country.iso2 === iso2)?.dialCode ?? '91';

/** The mobile number without its country code. */
export function nationalNumber(mobile: string, iso2: string) {
  const prefix = `+${dialCode(iso2)}`;
  return mobile.startsWith(prefix) ? mobile.slice(prefix.length) : mobile;
}

export function formatMobile(mobile: string, iso2: string) {
  const national = nationalNumber(mobile, iso2);
  return national === mobile ? mobile : `+${dialCode(iso2)} ${national}`;
}

function today() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function ageFrom(dateOfBirth: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth) || dateOfBirth < '1900-01-01' || dateOfBirth >= today()) return null;
  const now = today();
  const years = Number(now.slice(0, 4)) - Number(dateOfBirth.slice(0, 4));
  return now.slice(5) < dateOfBirth.slice(5) ? years - 1 : years;
}

type Props = {
  agent?: Agent;
  /** Resolves to a message to show, or null when nothing needs to be shown. */
  onSubmit: (input: AgentInput) => Promise<string | null>;
  actions: (saving: boolean) => ReactNode;
  /** Set when the form sits inside the admin's modal dialog, where the introduction is optional. */
  inDialog?: boolean;
  /** Public registration only: the applicant must consent before submitting. */
  requireConsent?: boolean;
  /** Public registration only: ask for the personal details first, then the address. */
  twoStep?: boolean;
};

const STEPS = ['About you', 'Address'];

/** The one set of agent fields, shared by public registration and the admin workspace. */
export function AgentForm({ agent, onSubmit, actions, inDialog, requireConsent, twoStep }: Props) {
  const [values, setValues] = useState(() => ({
    name: agent?.name ?? '',
    dateOfBirth: agent?.dateOfBirth ?? '',
    pincode: agent?.pincode ?? '',
    city: agent?.city ?? '',
    state: agent?.state ?? '',
    addressLine1: agent?.addressLine1 ?? '',
    addressLine2: agent?.addressLine2 ?? '',
    email: agent?.email ?? '',
    mobileCountry: agent?.mobileCountry ?? 'in',
    mobile: agent ? nationalNumber(agent.mobile, agent.mobileCountry) : '',
    about: agent?.about ?? '',
  }));
  const [lookup, setLookup] = useState<Lookup>(agent ? 'found' : 'idle');
  const [invalid, setInvalid] = useState<Invalid | null>(null);
  const [saving, setSaving] = useState(false);
  const [consent, setConsent] = useState(false);
  const [step, setStep] = useState(1);
  const stepRef = useRef(1);
  const historyKey = useId();
  /** Where focus goes once the next step is on screen: a field name, or the step heading. */
  const pendingFocus = useRef<string | null>(null);
  const stepHeading = useRef<HTMLHeadingElement>(null);
  const busy = useRef(false);
  const request = useRef<AbortController | null>(null);
  const form = useRef<HTMLFormElement>(null);

  useEffect(() => () => request.current?.abort(), []);

  useEffect(() => {
    if (!twoStep) return;
    const onPopState = (event: PopStateEvent) => {
      if (event.state?.agentRegistrationKey === historyKey) {
        stepRef.current = 2;
        pendingFocus.current = '';
        setStep(2);
      } else if (stepRef.current === 2) {
        stepRef.current = 1;
        pendingFocus.current = '';
        setStep(1);
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [historyKey, twoStep]);

  useEffect(() => {
    const target = pendingFocus.current;
    if (target === null) return;
    pendingFocus.current = null;
    if (target) focusField(target);
    else stepHeading.current?.focus();
  }, [step]);

  function focusField(name: string) {
    (form.current?.elements.namedItem(name) as HTMLElement | null)?.focus();
  }

  function goTo(next: number, focus = '') {
    if (twoStep && stepRef.current === 1 && next === 2) {
      window.history.pushState(
        { ...window.history.state, agentRegistrationKey: historyKey },
        '',
        window.location.href,
      );
    }
    pendingFocus.current = focus;
    stepRef.current = next;
    setStep(next);
  }

  function set(field: keyof typeof values, value: string) {
    setValues((current) => ({ ...current, [field]: value }));
    setInvalid(null);
  }

  function changePincode(raw: string) {
    const pincode = raw.replace(/\D/g, '').slice(0, 6);
    if (pincode === values.pincode) return;
    request.current?.abort();
    setInvalid(null);
    const stored = agent && agent.pincode === pincode ? agent : null;
    setValues((current) => ({ ...current, pincode, city: stored?.city ?? '', state: stored?.state ?? '' }));
    if (stored) { setLookup('found'); return; }
    if (pincode.length < 6) { setLookup('idle'); return; }
    if (pincode.startsWith('0')) { setLookup('notfound'); return; }
    const controller = new AbortController();
    request.current = controller;
    setLookup('loading');
    getPincode(pincode, { signal: controller.signal })
      .then((place) => {
        if (controller.signal.aborted) return;
        setValues((current) => ({ ...current, city: place.city, state: place.state }));
        setLookup('found');
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        setLookup((error as { status?: number })?.status === 404 ? 'notfound' : 'unavailable');
      });
  }

  const text = (value: string) => value.trim();
  const problem = (field: string, message: string): Invalid => ({ field, message });

  function mobileNumber() {
    const typed = text(values.mobile);
    const digits = typed.replace(/\D/g, '');
    return typed.startsWith('+') ? `+${digits}` : `+${dialCode(values.mobileCountry)}${digits}`;
  }

  function identityProblem() {
    if (!text(values.name)) return problem('name', 'Enter the full name.');
    const years = ageFrom(values.dateOfBirth);
    if (years === null) return problem('dateOfBirth', 'Enter a valid date of birth.');
    if (years < MINIMUM_AGE) return problem('dateOfBirth', AGE_RULE);
    return null;
  }

  function addressProblem() {
    if (values.pincode.length !== 6 || lookup === 'notfound') return problem('pincode', 'Enter a valid six-digit Indian pincode.');
    if (lookup === 'loading') return problem('pincode', 'Still checking the pincode. Please try again in a moment.');
    if (!text(values.city)) return problem('city', 'Enter the city.');
    if (!text(values.state)) return problem('state', 'Enter the state.');
    if (!text(values.addressLine1)) return problem('addressLine1', 'Enter address line 1.');
    return null;
  }

  function contactProblem() {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text(values.email))) return problem('email', 'Enter a valid email address.');
    const dial = dialCode(values.mobileCountry);
    const mobile = mobileNumber();
    if (!/^[\d\s().+-]+$/.test(text(values.mobile)) || !/^\+[1-9]\d{7,14}$/.test(mobile) || !mobile.startsWith(`+${dial}`)) {
      return problem('mobile', 'Enter a valid mobile number for the chosen country code.');
    }
    if (dial === '91' && mobile.length !== 13) return problem('mobile', 'Enter a 10-digit Indian mobile number.');
    if (!inDialog && !text(values.about)) return problem('about', 'Tell us about yourself and why you want to be an agent.');
    return null;
  }

  const consentProblem = () => requireConsent && !consent
    ? problem('consent', 'Please tick the box to give your consent before submitting.') : null;

  const input = (): AgentInput => ({
    name: text(values.name), dateOfBirth: values.dateOfBirth, pincode: values.pincode,
    city: text(values.city), state: text(values.state),
    addressLine1: text(values.addressLine1), addressLine2: text(values.addressLine2),
    email: text(values.email), mobileCountry: values.mobileCountry, mobile: mobileNumber(),
    about: text(values.about),
  });

  function reject(found: Invalid, onStep: number) {
    setInvalid(found);
    if (twoStep && onStep !== step) goTo(onStep, found.field);
    else focusField(found.field);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy.current) return;
    if (twoStep && step === 1) {
      // Enter and the Next button both land here: check this step only, then move on.
      const found = identityProblem() ?? contactProblem();
      if (found) return reject(found, 1);
      setInvalid(null);
      return goTo(2);
    }
    if (twoStep) {
      const personal = identityProblem() ?? contactProblem();
      if (personal) return reject(personal, 1);
    }
    const found = twoStep
      ? addressProblem() ?? consentProblem()
      : identityProblem() ?? addressProblem() ?? contactProblem() ?? consentProblem();
    if (found) return reject(found, 2);
    busy.current = true; setSaving(true); setInvalid(null);
    let message: string | null;
    try {
      message = await onSubmit(input());
    } catch {
      message = 'Your registration could not be saved. Please try again.';
    } finally {
      busy.current = false;
      setSaving(false);
    }
    if (message) setInvalid({ field: '', message });
  }

  function back() {
    // A message from the server stays, so the applicant can see what to fix.
    setInvalid((current) => (current?.field ? null : current));
    if (window.history.state?.agentRegistrationKey === historyKey) {
      window.history.back();
    } else {
      goTo(1);
    }
  }

  const age = ageFrom(values.dateOfBirth);
  const manual = lookup === 'unavailable';
  const field = (name: keyof typeof values) => ({
    id: `agent-${name}`, name, className: 'agent-input', value: values[name],
    'data-testid': `input-agent-${name}`,
    'aria-invalid': invalid?.field === name || (name === 'pincode' && lookup === 'notfound'),
    'aria-describedby': invalid?.field === name ? 'agent-form-error' : undefined,
  });
  const typed = (name: keyof typeof values) => ({ ...field(name), onChange: (e: { target: { value: string } }) => set(name, e.target.value) });

  const identityFields = (
    <>
      <div className="agent-field agent-field--wide">
        <label htmlFor="agent-name">Name</label>
        <input {...typed('name')} maxLength={100} autoComplete={inDialog ? 'off' : 'name'} required />
      </div>
      <div className="agent-field agent-field--dob">
        <label htmlFor="agent-dateOfBirth">Date of birth</label>
        <input {...typed('dateOfBirth')} type="date" min="1900-01-01" max={today()} autoComplete={inDialog ? 'off' : 'bday'} required
          aria-describedby={invalid?.field === 'dateOfBirth' ? 'agent-age-rule agent-form-error' : 'agent-age-rule'} />
      </div>
      <div className="agent-field agent-field--age">
        <label htmlFor="agent-age">Age</label>
        <input id="agent-age" className="agent-input" value={age ?? ''} readOnly data-testid="input-agent-age" />
      </div>
      <p id="agent-age-rule" className="agent-hint agent-field--wide" data-testid="text-agent-age-rule">{AGE_RULE}</p>
    </>
  );

  const addressFields = (
    <>
      <div className="agent-field agent-field--pincode">
        <label htmlFor="agent-pincode">Pincode</label>
        <input {...field('pincode')} onChange={(e) => changePincode(e.target.value)} inputMode="numeric" autoComplete={inDialog ? 'off' : 'postal-code'} required />
      </div>
      <div className="agent-field agent-field--city">
        <label htmlFor="agent-city">City</label>
        <input {...typed('city')} readOnly={!manual} maxLength={100} required />
      </div>
      <div className="agent-field agent-field--state">
        <label htmlFor="agent-state">State</label>
        <input {...typed('state')} readOnly={!manual} maxLength={100} required />
      </div>
      <div className="agent-field agent-field--country">
        <label htmlFor="agent-country">Country</label>
        <input id="agent-country" className="agent-input" value={lookup === 'found' || manual ? 'India' : ''} readOnly data-testid="input-agent-country" />
      </div>
      <p className={`agent-hint agent-field--wide${lookup === 'notfound' ? ' is-error' : ''}`} aria-live="polite" data-testid="text-agent-pincode">
        {lookup === 'loading' ? 'Checking the pincode…'
          : lookup === 'notfound' ? 'We could not find that pincode. Check the six digits and try again.'
            : manual ? 'Pincode lookup is unavailable right now. Please type the city and state.'
              : 'City, state and country are filled from the pincode.'}
      </p>
      <div className="agent-field agent-field--wide">
        <label htmlFor="agent-addressLine1">Address line 1</label>
        <input {...typed('addressLine1')} maxLength={200} autoComplete={inDialog ? 'off' : 'address-line1'} required />
      </div>
      <div className="agent-field agent-field--wide">
        <label htmlFor="agent-addressLine2">Address line 2 <span>(optional)</span></label>
        <input {...typed('addressLine2')} maxLength={200} autoComplete={inDialog ? 'off' : 'address-line2'} />
      </div>
    </>
  );

  const contactFields = (
    <>
      <div className="agent-field agent-field--wide agent-field--email">
        <label htmlFor="agent-email">Email</label>
        <input {...typed('email')} type="email" maxLength={254} autoComplete={inDialog ? 'off' : 'email'} required />
      </div>
      <div className="agent-field agent-field--wide agent-field--mobile">
        <label htmlFor="agent-mobile">Mobile number</label>
        <div className="agent-phone">
          <CountryPicker value={values.mobileCountry} onChange={(iso2) => set('mobileCountry', iso2)} modal={inDialog} />
          <input {...typed('mobile')} type="tel" maxLength={24} autoComplete={inDialog ? 'off' : 'tel-national'} required />
        </div>
      </div>
      <div className="agent-field agent-field--wide">
        <label htmlFor="agent-about">Tell us about yourself and why you want to be an agent{inDialog && <span> (optional)</span>}</label>
        <textarea {...typed('about')} rows={twoStep ? 3 : 5} maxLength={ABOUT_LIMIT} required={!inDialog}
          aria-describedby={invalid?.field === 'about' ? 'agent-about-count agent-form-error' : 'agent-about-count'} />
        <p id="agent-about-count" className="agent-count" data-testid="text-agent-about-count">
          {values.about.length.toLocaleString('en-US')} / {ABOUT_LIMIT.toLocaleString('en-US')} characters
        </p>
      </div>
    </>
  );

  return (
    <form ref={form} className={`agent-form${twoStep ? ' agent-form--stepped' : ''}`} onSubmit={submit} noValidate>
      {twoStep && (
        <div className="agent-step agent-field--wide">
          <h2 ref={stepHeading} tabIndex={-1} data-testid="text-agent-step"><Rainbow>Step {step} of {STEPS.length}<span className="agent-step__name"> · {STEPS[step - 1]}</span></Rainbow></h2>
          <div className="agent-step__bar" aria-hidden="true">{STEPS.map((name, index) => <i key={name} className={index < step ? 'is-done' : ''} />)}</div>
        </div>
      )}
      {!twoStep && <>{identityFields}{addressFields}{contactFields}</>}
      {twoStep && step === 1 && <>{identityFields}{contactFields}</>}
      {twoStep && step === 2 && addressFields}
      {(!twoStep || step === 2) && <>
      {requireConsent && (
        <label className="consent agent-consent agent-field--wide">
          <input type="checkbox" name="consent" checked={consent} required data-testid="input-agent-consent"
            aria-invalid={invalid?.field === 'consent'} aria-describedby={invalid?.field === 'consent' ? 'agent-form-error' : undefined}
            onChange={(e) => { setConsent(e.target.checked); setInvalid(null); }} />
          <span>I have read the <a href={`${import.meta.env.BASE_URL}privacy#agent-registration`} target="_blank" rel="noreferrer">Privacy Policy</a> and consent to HABLAR processing my personal details to review my agent application, under India&apos;s DPDP Act and the GDPR where applicable.</span>
        </label>
      )}
      </>}
      {invalid && <p id="agent-form-error" className="form-status form-status--error agent-field--wide" role="alert" data-testid="text-agent-form-error">{invalid.message}</p>}
      <div className="agent-actions agent-field--wide">
        {twoStep && step === 1 ? (
          <button key="next" type="submit" className="button-primary" data-testid="button-agent-next">
            Next <ArrowRight size={17} aria-hidden="true" />
          </button>
        ) : (
          <>
            {twoStep && (
              <button key="back" type="button" className="agent-back" onClick={back} disabled={saving} data-testid="button-agent-back">
                <ArrowLeft size={16} aria-hidden="true" /> Back
              </button>
            )}
            {actions(saving)}
          </>
        )}
      </div>
    </form>
  );
}
