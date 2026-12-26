import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { getPincode, type Agent, type AgentInput } from '@workspace/api-client-react';
import { CountryPicker, phoneCountries } from '@/components/country-picker';
import './agent-form.css';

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
};

/** The one set of agent fields, shared by public registration and the admin workspace. */
export function AgentForm({ agent, onSubmit, actions, inDialog, requireConsent }: Props) {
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
  const busy = useRef(false);
  const request = useRef<AbortController | null>(null);
  const form = useRef<HTMLFormElement>(null);

  useEffect(() => () => request.current?.abort(), []);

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

  function check(): { problem: Invalid } | { input: AgentInput } {
    const text = (value: string) => value.trim();
    const problem = (field: string, message: string) => ({ problem: { field, message } });
    if (!text(values.name)) return problem('name', 'Enter the full name.');
    const years = ageFrom(values.dateOfBirth);
    if (years === null) return problem('dateOfBirth', 'Enter a valid date of birth.');
    if (years < MINIMUM_AGE) return problem('dateOfBirth', AGE_RULE);
    if (values.pincode.length !== 6 || lookup === 'notfound') return problem('pincode', 'Enter a valid six-digit Indian pincode.');
    if (lookup === 'loading') return problem('pincode', 'Still checking the pincode. Please try again in a moment.');
    if (!text(values.city)) return problem('city', 'Enter the city.');
    if (!text(values.state)) return problem('state', 'Enter the state.');
    if (!text(values.addressLine1)) return problem('addressLine1', 'Enter address line 1.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text(values.email))) return problem('email', 'Enter a valid email address.');
    const typed = text(values.mobile);
    const dial = dialCode(values.mobileCountry);
    const digits = typed.replace(/\D/g, '');
    const mobile = typed.startsWith('+') ? `+${digits}` : `+${dial}${digits}`;
    if (!/^[\d\s().+-]+$/.test(typed) || !/^\+[1-9]\d{7,14}$/.test(mobile) || !mobile.startsWith(`+${dial}`)) {
      return problem('mobile', 'Enter a valid mobile number for the chosen country code.');
    }
    if (dial === '91' && mobile.length !== 13) return problem('mobile', 'Enter a 10-digit Indian mobile number.');
    if (!inDialog && !text(values.about)) return problem('about', 'Tell us about yourself and why you want to be an agent.');
    if (requireConsent && !consent) return problem('consent', 'Please tick the box to give your consent before submitting.');
    return {
      input: {
        name: text(values.name), dateOfBirth: values.dateOfBirth, pincode: values.pincode,
        city: text(values.city), state: text(values.state),
        addressLine1: text(values.addressLine1), addressLine2: text(values.addressLine2),
        email: text(values.email), mobileCountry: values.mobileCountry, mobile,
        about: text(values.about),
      },
    };
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy.current) return;
    const result = check();
    if ('problem' in result) {
      setInvalid(result.problem);
      (form.current?.elements.namedItem(result.problem.field) as HTMLElement | null)?.focus();
      return;
    }
    busy.current = true; setSaving(true); setInvalid(null);
    const message = await onSubmit(result.input);
    busy.current = false; setSaving(false);
    if (message) setInvalid({ field: '', message });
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

  return (
    <form ref={form} className="agent-form" onSubmit={submit} noValidate>
      <div className="agent-field agent-field--wide">
        <label htmlFor="agent-name">Name</label>
        <input {...typed('name')} maxLength={100} autoComplete={inDialog ? 'off' : 'name'} required />
      </div>
      <div className="agent-field">
        <label htmlFor="agent-dateOfBirth">Date of birth</label>
        <input {...typed('dateOfBirth')} type="date" min="1900-01-01" max={today()} autoComplete={inDialog ? 'off' : 'bday'} required
          aria-describedby={invalid?.field === 'dateOfBirth' ? 'agent-age-rule agent-form-error' : 'agent-age-rule'} />
      </div>
      <div className="agent-field">
        <label htmlFor="agent-age">Age</label>
        <input id="agent-age" className="agent-input" value={age ?? ''} readOnly data-testid="input-agent-age" />
      </div>
      <p id="agent-age-rule" className="agent-hint agent-field--wide" data-testid="text-agent-age-rule">{AGE_RULE}</p>
      <div className="agent-field">
        <label htmlFor="agent-pincode">Pincode</label>
        <input {...field('pincode')} onChange={(e) => changePincode(e.target.value)} inputMode="numeric" autoComplete={inDialog ? 'off' : 'postal-code'} required />
      </div>
      <div className="agent-field">
        <label htmlFor="agent-city">City</label>
        <input {...typed('city')} readOnly={!manual} maxLength={100} required />
      </div>
      <div className="agent-field">
        <label htmlFor="agent-state">State</label>
        <input {...typed('state')} readOnly={!manual} maxLength={100} required />
      </div>
      <div className="agent-field">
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
      <div className="agent-field agent-field--wide">
        <label htmlFor="agent-email">Email</label>
        <input {...typed('email')} type="email" maxLength={254} autoComplete={inDialog ? 'off' : 'email'} required />
      </div>
      <div className="agent-field agent-field--wide">
        <label htmlFor="agent-mobile">Mobile number</label>
        <div className="agent-phone">
          <CountryPicker value={values.mobileCountry} onChange={(iso2) => set('mobileCountry', iso2)} modal={inDialog} />
          <input {...typed('mobile')} type="tel" maxLength={24} autoComplete={inDialog ? 'off' : 'tel-national'} required />
        </div>
      </div>
      <div className="agent-field agent-field--wide">
        <label htmlFor="agent-about">Tell us about yourself and why you want to be an agent{inDialog && <span> (optional)</span>}</label>
        <textarea {...typed('about')} rows={5} maxLength={ABOUT_LIMIT} required={!inDialog}
          aria-describedby={invalid?.field === 'about' ? 'agent-about-count agent-form-error' : 'agent-about-count'} />
        <p id="agent-about-count" className="agent-count" data-testid="text-agent-about-count">
          {values.about.length.toLocaleString('en-US')} / {ABOUT_LIMIT.toLocaleString('en-US')} characters
        </p>
      </div>
      {requireConsent && (
        <label className="consent agent-consent agent-field--wide">
          <input type="checkbox" name="consent" checked={consent} required data-testid="input-agent-consent"
            aria-invalid={invalid?.field === 'consent'} aria-describedby={invalid?.field === 'consent' ? 'agent-form-error' : undefined}
            onChange={(e) => { setConsent(e.target.checked); setInvalid(null); }} />
          <span>I have read the <a href={`${import.meta.env.BASE_URL}privacy#agent-registration`} target="_blank" rel="noreferrer">Privacy Policy</a> and consent to HABLAR processing my personal details to review my agent application, under India&apos;s DPDP Act and the GDPR where applicable.</span>
        </label>
      )}
      {invalid && <p id="agent-form-error" className="form-status form-status--error agent-field--wide" role="alert" data-testid="text-agent-form-error">{invalid.message}</p>}
      <div className="agent-actions agent-field--wide">{actions(saving)}</div>
    </form>
  );
}
