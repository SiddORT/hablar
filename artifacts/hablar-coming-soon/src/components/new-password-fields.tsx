import { useState } from 'react';
import { Copy, Eye, EyeOff, KeyRound } from 'lucide-react';
import { generatePassword } from '@/lib/password';
import './new-password-fields.css';

export type PasswordValues = { password: string; confirmPassword: string };
type Name = keyof PasswordValues;

const LABELS: Record<Name, string> = { password: 'Password', confirmPassword: 'Confirm password' };

/** Password, confirmation and generator for a registration form. */
export function NewPasswordFields({ prefix, values, onChange, invalid, errorId, ruleFirst = false }: {
  /** Start of the ids and test ids: "agent" or "listener". */
  prefix: string;
  values: PasswordValues;
  onChange: (values: PasswordValues) => void;
  invalid: string | undefined;
  errorId: string;
  /** Puts the password rule straight under the fields, above the generator. */
  ruleFirst?: boolean;
}) {
  const [shown, setShown] = useState<Record<Name, boolean>>({ password: false, confirmPassword: false });
  const [notice, setNotice] = useState('');

  function generate() {
    const password = generatePassword();
    onChange({ password, confirmPassword: password });
    setShown({ password: true, confirmPassword: true });
    setNotice('A strong password is filled into both fields. Copy it and keep it somewhere safe.');
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(values.password);
      setNotice('Password copied.');
    } catch {
      setShown((current) => ({ ...current, password: true }));
      setNotice('It could not be copied. Select the password and copy it yourself.');
    }
  }

  const rule = <p className="agent-hint agent-field--wide" id={`${prefix}-password-rule`}>At least 8 characters. Avoid common passwords such as “password”.</p>;

  return (
    <>
      {(Object.keys(LABELS) as Name[]).map((name) => {
        const id = `${prefix}-${name}`;
        const Icon = shown[name] ? EyeOff : Eye;
        return (
          <div className="agent-field agent-field--wide" key={name}>
            <label htmlFor={id}>{LABELS[name]}</label>
            <div className="new-password">
              <input className="agent-input" id={id} name={name} data-testid={`input-${id}`} type={shown[name] ? 'text' : 'password'}
                value={values[name]} maxLength={1024} autoComplete="new-password" autoCapitalize="none" spellCheck={false} required
                aria-invalid={invalid === name} aria-describedby={invalid === name ? errorId : name === 'password' ? `${id}-rule` : undefined}
                onChange={(event) => { setNotice(''); onChange({ ...values, [name]: event.target.value }); }} />
              <button type="button" className="new-password__toggle" data-testid={`button-${id}-toggle`} aria-controls={id}
                aria-label={`${shown[name] ? 'Hide' : 'Show'} ${LABELS[name].toLowerCase()}`}
                onClick={() => setShown((current) => ({ ...current, [name]: !current[name] }))}>
                <Icon size={20} aria-hidden="true" />
              </button>
            </div>
          </div>
        );
      })}
      {ruleFirst && rule}
      <div className="new-password__tools agent-field--wide">
        <button type="button" className="new-password__tool" onClick={generate} data-testid={`button-${prefix}-generate-password`}>
          <KeyRound size={16} aria-hidden="true" /> Generate password
        </button>
        {values.password && (
          <button type="button" className="new-password__tool" onClick={() => { void copy(); }} data-testid={`button-${prefix}-copy-password`}>
            <Copy size={16} aria-hidden="true" /> Copy password
          </button>
        )}
      </div>
      {!ruleFirst && rule}
      <p className="new-password__notice agent-field--wide" role="status" data-testid={`text-${prefix}-password-notice`}>{notice}</p>
    </>
  );
}
