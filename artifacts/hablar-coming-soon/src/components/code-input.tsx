import { useEffect, useRef, type CSSProperties, type InputHTMLAttributes } from 'react';
import { REGEXP_ONLY_DIGITS } from 'input-otp';
import { InputOTP, InputOTPGroup, InputOTPSlot } from '@/components/ui/input-otp';
import './code-input.css';

/** 'correct' and 'wrong' are only ever set from the server's answer. */
export type CodeStatus = 'idle' | 'checking' | 'correct' | 'wrong';

const LENGTH = 6;

/** Leaves the green or red boxes on screen long enough to be seen. */
export const holdCodeStatus = () => new Promise<void>((resolve) => window.setTimeout(resolve, 700));

/** The API's replies for a wrong, expired or locked code; other refusals (such as a country code) are not. */
export const isCodeRejection = (message: string) => /^(That code|Too many wrong attempts)/.test(message);

type Props = Pick<InputHTMLAttributes<HTMLInputElement>, 'id' | 'autoFocus' | 'required' | 'aria-invalid' | 'aria-describedby'> & {
  'data-testid': string;
  value: string;
  status: CodeStatus;
  busy: boolean;
  onChange: (value: string) => void;
  onComplete: (value: string) => void;
};

/** Six digit boxes drawn over one real input, so paste and one-time-code autofill work as usual. */
export function CodeInput({ value, status, busy, onChange, onComplete, ...props }: Props) {
  const input = useRef<HTMLInputElement>(null);
  const previous = useRef(status);

  // A rejected code has just been cleared: start again at the first box.
  useEffect(() => {
    if (previous.current === 'wrong' && status === 'idle') input.current?.focus();
    previous.current = status;
  }, [status]);

  return (
    <div className="code-input" data-status={status}>
      <InputOTP {...props} ref={input} name="code" maxLength={LENGTH} value={value} readOnly={busy}
        inputMode="numeric" autoComplete="one-time-code" pattern={REGEXP_ONLY_DIGITS}
        pushPasswordManagerStrategy="none" containerClassName="code-input__container"
        pasteTransformer={(text) => text.replace(/\D/g, '')}
        onPasteCapture={(event) => {
          // A whole pasted code replaces what is there, wherever the cursor is.
          if (event.clipboardData.getData('text/plain').replace(/\D/g, '').length >= LENGTH) {
            event.currentTarget.setSelectionRange(0, event.currentTarget.value.length);
          }
        }}
        onChange={(next) => {
          if (busy) return;
          onChange(next);
          // Not the library's onComplete: that misses a new code pasted over a full one.
          if (next.length === LENGTH && next !== value) onComplete(next);
        }}>
        <InputOTPGroup className="code-input__group" aria-hidden="true">
          {Array.from({ length: LENGTH }, (_, index) => (
            <InputOTPSlot key={index} index={index} className="code-input__slot" style={{ '--i': index } as CSSProperties} />
          ))}
        </InputOTPGroup>
      </InputOTP>
    </div>
  );
}
