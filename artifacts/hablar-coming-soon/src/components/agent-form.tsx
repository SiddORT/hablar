import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { getPincode, type Agent, type AgentInput } from '@workspace/api-client-react';
import { ArrowLeft, ArrowRight } from 'lucide-react';
import { CountryPicker, phoneCountries } from '@/components/country-picker';
import { LocationPicker } from '@/components/location-picker';
import { NewPasswordFields } from '@/components/new-password-fields';
import { passwordProblem } from '@/lib/password';
import { listedName, useLocations } from '@/lib/locations';
import './agent-form.css';
import { Rainbow } from '@/components/rainbow-text';

// Mirrors MINIMUM_AGE in the API, which enforces it.
const MINIMUM_AGE = 18;
const AGE_RULE = `Agents must be at least ${MINIMUM_AGE} years old.`;
const ABOUT_LIMIT = 1000;
const INDIA = 'India';
const POSTAL_LIMIT = 20;

type Lookup = 'idle' | 'loading' | 'found' | 'notfound' | 'unavailable';
type Invalid = { field: string; message: string };

export const dialCode = (iso2: string) => phoneCountries.find((country) => country.iso2 === iso2)?.dialCode ?? '91';

/** The mobile number without its country code. */
export function nationalNumber(mobile: string, iso2: string) {
  const prefix = `+${dialCode(iso2)}`;
  return mobile.startsWith(prefix) ? mobile.slice(prefix.length) : mobile;
}

export function formatMobile(mobile: string, iso2: string) {
  const national = nationalNumber(mobile, iso2);
  return national === mobile ? mobile : `+${dialCode(iso2)} ${national}`;
}

export function today() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

export function ageFrom(dateOfBirth: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth) || dateOfBirth < '1900-01-01' || dateOfBirth >= today()) return null;
  const now = today();
  const years = Number(now.slice(0, 4)) - Number(dateOfBirth.slice(0, 4));
  return now.slice(5) < dateOfBirth.slice(5) ? years - 1 : years;
}

type Props = {
  agent?: Agent;
  /** Resolves to a message to show, or null when nothing needs to be shown. */
  onSubmit: (input: AgentInput, password: string) => Promise<string | null>;
  actions: (saving: boolean) => ReactNode;
  /** Set when the form sits inside the admin's modal dialog, where the introduction is optional. */
  inDialog?: boolean;
  /** Public registration only: the applicant must consent before submitting. */
  requireConsent?: boolean;
  /** Public registration only: the applicant also chooses a password. */
  choosePassword?: boolean;
  /** Public registration only: ask for the personal details first, then the address. */
  twoStep?: boolean;
};

const STEPS = ['About you', 'Address'];

/** The one set of agent fields, shared by public registration and the admin workspace. */
export function AgentForm({ agent, onSubmit, actions, inDialog, requireConsent, choosePassword, twoStep }: Props) {
  const [values, setValues] = useState(() => ({
    name: agent?.name ?? '',
    dateOfBirth: agent?.dateOfBirth ?? '',
    country: agent?.country || INDIA,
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
  const [passwords, setPasswords] = useState({ password: '', confirmPassword: '' });
  const [step, setStep] = useState(1);
  const stepRef = useRef(1);
  const historyKey = useId();
  /** Where focus goes once the next step is on screen: a field name, or the step heading. */
  const pendingFocus = useRef<string | null>(null);
  const stepHeading = useRef<HTMLHeadingElement>(null);
  const busy = useRef(false);
  const request = useRef<AbortController | null>(null);
  /** The state and city as the last lookup returned them. */
  const lookedUp = useRef<{ state: string; city: string } | null>(null);
  const pincodeHint = useRef<HTMLParagraphElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const places = useLocations(values.country);
  const indian = values.country === INDIA;
  const stateNames = Object.keys(places.states);
  const cityNames = places.states[values.state] ?? [];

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

  /** Sets an Indian pincode and fills the state and city it belongs to. */
  function applyPincode(pincode: string) {
    request.current?.abort();
    lookedUp.current = null;
    setInvalid(null);
    const stored = agent && agent.country === INDIA && agent.pincode === pincode ? agent : null;
    setValues((current) => ({ ...current, pincode, city: stored?.city ?? '', state: stored?.state ?? '' }));
    if (stored) { setLookup('found'); return; }
    if (pincode.length < 6) { setLookup('idle'); return; }
    if (pincode.startsWith('0')) { setLookup('notfound'); return; }
    lookUp(pincode);
  }

  /** Looks a pincode up, filling only what is still empty so a retry never replaces a choice made by hand. */
  function lookUp(pincode: string) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLookup('loading');
    getPincode(pincode, { signal: controller.signal })
      .then((place) => {
        if (controller.signal.aborted) return;
        lookedUp.current = place;
        setValues((current) => {
          const state = current.state || place.state;
          // A city is only filled in under the state it belongs to.
          const sameState = listedName(place.state, [state]) === state;
          return { ...current, state, city: current.city || (sameState ? place.city : '') };
        });
        setLookup('found');
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        setLookup((error as { status?: number })?.status === 404 ? 'notfound' : 'unavailable');
      });
  }

  function changePincode(raw: string) {
    if (!indian) return set('pincode', raw.slice(0, POSTAL_LIMIT));
    const pincode = raw.replace(/\D/g, '').slice(0, 6);
    if (pincode !== values.pincode) applyPincode(pincode);
  }

  function changeCountry(country: string) {
    if (country === values.country) return;
    request.current?.abort();
    setLookup('idle');
    set('country', country);
    setValues((current) => ({ ...current, state: '', city: '' }));
    // A postal code from another country's format is not a pincode.
    if (country === INDIA) applyPincode(/^\d{1,6}$/.test(values.pincode) ? values.pincode : '');
  }

  function changeState(state: string) {
    if (state === values.state) return;
    set('state', state);
    setValues((current) => ({ ...current, city: '' }));
  }

  // India Post's names are shown with the list's spelling where it has one, so its cities are offered.
  useEffect(() => {
    if (!indian || lookup !== 'found' || places.statesStatus !== 'ready') return;
    setValues((current) => {
      // A saved agent keeps exactly what was stored.
      if (agent && current.state === agent.state && current.city === agent.city) return current;
      // Only what the lookup filled in is respelt; a choice made by hand stays as made.
      const found = lookedUp.current;
      const state = current.state === found?.state ? listedName(current.state, Object.keys(places.states)) : current.state;
      const city = current.city === found?.city ? listedName(current.city, places.states[state] ?? []) : current.city;
      return state === current.state && city === current.city ? current : { ...current, state, city };
    });
  }, [indian, lookup, places.statesStatus]);

  const listFailed = places.statesStatus === 'error';
  const lookupFailed = indian && lookup === 'unavailable';

  function retryPlaces() {
    // The button goes away while retrying, so keep focus beside it.
    pincodeHint.current?.focus();
    places.retry();
    if (lookupFailed) lookUp(values.pincode);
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
    if (indian) {
      if (values.pincode.length !== 6 || lookup === 'notfound') return problem('pincode', 'Enter a valid six-digit Indian pincode.');
      if (lookup === 'loading') return problem('pincode', 'Still checking the pincode. Please try again in a moment.');
      if (!text(values.state)) return problem('state', 'Choose the state.');
      if (!text(values.city)) return problem('city', 'Choose or type the city.');
    } else {
      if (places.statesStatus === 'loading') return problem('country', 'Still loading the list of states. Please try again in a moment.');
      // Only what the list offers is required, so a country without states or cities is not blocked.
      if (stateNames.length && !values.state) return problem('state', 'Choose the state.');
      if (cityNames.length && !values.city) return problem('city', 'Choose or type the city.');
    }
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

  function chosenPasswordProblem() {
    if (!choosePassword) return null;
    const weak = passwordProblem(passwords.password);
    if (weak) return problem('password', weak);
    if (passwords.password !== passwords.confirmPassword) return problem('confirmPassword', 'The two passwords do not match.');
    return null;
  }

  const consentProblem = () => requireConsent && !consent
    ? problem('consent', 'Please tick the box to give your consent before submitting.') : null;

  const input = (): AgentInput => ({
    name: text(values.name), dateOfBirth: values.dateOfBirth, country: values.country, pincode: text(values.pincode),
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
      ? addressProblem() ?? chosenPasswordProblem() ?? consentProblem()
      : identityProblem() ?? addressProblem() ?? contactProblem() ?? chosenPasswordProblem() ?? consentProblem();
    if (found) return reject(found, 2);
    busy.current = true; setSaving(true); setInvalid(null);
    let message: string | null;
    try {
      message = await onSubmit(input(), passwords.password);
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
  const picker = (name: 'country' | 'state' | 'city') => ({
    name, value: values[name], modal: inDialog, invalid: invalid?.field === name,
    describedBy: invalid?.field === name ? 'agent-form-error' : undefined,
    loading: (name === 'country' ? places.countriesStatus : places.statesStatus) === 'loading',
    onOpen: places.retry,
  });
  const notFound = indian && lookup === 'notfound';
  const field = (name: keyof typeof values) => ({
    id: `agent-${name}`, name, className: 'agent-input', value: values[name],
    'data-testid': `input-agent-${name}`,
    'aria-invalid': invalid?.field === name || (name === 'pincode' && notFound),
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
      <div className="agent-field agent-field--country">
        <label htmlFor="agent-country">Country</label>
        <LocationPicker {...picker('country')} label="Country" options={places.countries} onChange={changeCountry}
          placeholder="Choose a country" emptyText="No countries found." />
      </div>
      <div className="agent-field agent-field--pincode">
        <label htmlFor="agent-pincode">{indian ? 'Pincode' : <>Postal code <span>(optional)</span></>}</label>
        <input {...field('pincode')} onChange={(e) => changePincode(e.target.value)} inputMode={indian ? 'numeric' : 'text'}
          maxLength={indian ? undefined : POSTAL_LIMIT} autoComplete={inDialog ? 'off' : 'postal-code'} required={indian} />
      </div>
      <div className="agent-field agent-field--state">
        <label htmlFor="agent-state">State</label>
        {/* Typing a state is allowed only if the list itself could not be loaded. */}
        <LocationPicker {...picker('state')} label="State" options={stateNames} onChange={changeState}
          allowCustom={places.statesStatus === 'error'} disabled={indian && lookup === 'loading'}
          placeholder={places.statesStatus === 'ready' && !stateNames.length ? 'No states listed' : 'Choose a state'}
          emptyText={stateNames.length ? 'No states found.' : places.statesStatus === 'error' ? 'The list could not be loaded. Type the state.' : 'No states are listed for this country.'} />
      </div>
      <div className="agent-field agent-field--city">
        <label htmlFor="agent-city">City</label>
        <LocationPicker {...picker('city')} label="City" options={cityNames} onChange={(city) => set('city', city)}
          allowCustom disabled={(indian && lookup === 'loading') || (stateNames.length > 0 && !values.state)}
          placeholder={stateNames.length && !values.state ? 'Choose a state first' : 'Choose a city'}
          emptyText="Type the name of your city." />
      </div>
      <p ref={pincodeHint} tabIndex={-1} className={`agent-hint agent-field--wide${notFound ? ' is-error' : ''}`} aria-live="polite" data-testid="text-agent-pincode">
        {!indian ? (listFailed ? 'The state list could not be loaded. Type your state and city.' : 'Choose your state and city. You can type a city that is not listed.')
          : lookup === 'loading' ? 'Checking the pincode…'
            : notFound ? 'We could not find that pincode. Check the six digits and try again.'
              : lookupFailed ? `Pincode lookup is unavailable right now. Please ${listFailed ? 'type' : 'choose'} the state and city.`
                : listFailed ? (lookup === 'found' ? 'The state list could not be loaded.' : 'The state list could not be loaded. Type the state and city.')
                  : 'State and city are filled from the pincode.'}
        {(listFailed || lookupFailed) && (
          <> <button type="button" className="agent-retry" onClick={retryPlaces} data-testid="button-agent-retry">Try again</button></>
        )}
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
      {choosePassword && (
        <NewPasswordFields prefix="agent" values={passwords} invalid={invalid?.field} errorId="agent-form-error"
          onChange={(next) => { setPasswords(next); setInvalid(null); }} />
      )}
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
