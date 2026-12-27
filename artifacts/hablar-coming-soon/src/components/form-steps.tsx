import { useEffect, useId, useRef, useState } from 'react';
import { Rainbow } from '@/components/rainbow-text';

type Options = {
  /** The property of the browser history state that marks step 2. */
  stateName: string;
  /** False for a form shown all at once. */
  enabled?: boolean;
  focusField: (name: string) => void;
};

/** The two steps of a registration form, with focus handling and the browser's Back button. */
export function useFormSteps({ stateName, enabled = true, focusField }: Options) {
  const [step, setStep] = useState(1);
  const stepRef = useRef(1);
  const historyKey = useId();
  /** Where focus goes once the next step is on screen: a field name, or the step heading. */
  const pendingFocus = useRef<string | null>(null);
  const stepHeading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (!enabled) return;
    const onPopState = (event: PopStateEvent) => {
      if (event.state?.[stateName] === historyKey) {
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
  }, [historyKey, stateName, enabled]);

  useEffect(() => {
    const target = pendingFocus.current;
    if (target === null) return;
    pendingFocus.current = null;
    if (target) focusField(target);
    else stepHeading.current?.focus();
  }, [step]);

  function goTo(next: number, focus = '') {
    if (enabled && stepRef.current === 1 && next === 2) {
      window.history.pushState(
        { ...window.history.state, [stateName]: historyKey },
        '',
        window.location.href,
      );
    }
    pendingFocus.current = focus;
    stepRef.current = next;
    setStep(next);
  }

  const onStepEntry = () => window.history.state?.[stateName] === historyKey;

  /** The Back button: the same move as the browser's. */
  function back() {
    if (onStepEntry()) window.history.back();
    else goTo(1);
  }

  /** Puts a field on screen and focuses it, moving to its step if needed. */
  function showField(name: string, onStep: number) {
    if (!enabled || onStep === stepRef.current) return focusField(name);
    goTo(onStep, name);
    // Drops step 2's history entry, so the next Back does not land on it again.
    if (onStep === 1 && onStepEntry()) window.history.back();
  }

  return { step, stepHeading, goTo, back, showField };
}

export function FormStepHeading({ step, names, headingRef, testId }: {
  step: number;
  names: string[];
  headingRef: React.Ref<HTMLHeadingElement>;
  testId: string;
}) {
  return (
    <div className="agent-step agent-field--wide">
      <h2 ref={headingRef} tabIndex={-1} data-testid={testId}><Rainbow>Step {step} of {names.length}<span className="agent-step__name"> · {names[step - 1]}</span></Rainbow></h2>
      <div className="agent-step__bar" aria-hidden="true">{names.map((name, index) => <i key={name} className={index < step ? 'is-done' : ''} />)}</div>
    </div>
  );
}
