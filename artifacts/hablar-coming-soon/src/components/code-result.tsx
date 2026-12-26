import { useEffect, useState } from 'react';
import './code-result.css';

type Result = 'success' | 'error';
type Play = { result: Result; id: number };

const EVENT = 'hablar:code-result';
const SPOKEN: Record<Result, string> = { success: 'Code correct.', error: 'Wrong code.' };

/** Shows the right or wrong animation. It only decorates: nothing waits for it. */
export function playCodeResult(result: Result) {
  window.dispatchEvent(new CustomEvent<Result>(EVENT, { detail: result }));
}

/** Mounted once, above the routes, so the animation carries on when sign-in changes the page. */
export function CodeResultHost() {
  const [play, setPlay] = useState<Play | null>(null);

  useEffect(() => {
    let id = 0;
    let timer: number | undefined;
    const show = (event: Event) => {
      window.clearTimeout(timer);
      id += 1;
      setPlay({ result: (event as CustomEvent<Result>).detail, id });
      timer = window.setTimeout(() => setPlay(null), 1800);
    };
    window.addEventListener(EVENT, show);
    return () => { window.clearTimeout(timer); window.removeEventListener(EVENT, show); };
  }, []);

  return (
    <>
      <p className="visually-hidden" aria-live="assertive" data-testid="text-code-result">{play ? SPOKEN[play.result] : ''}</p>
      {play && (
        <div key={play.id} className={`code-result code-result--${play.result}`} aria-hidden="true" data-testid={`animation-code-${play.result}`}>
          <div className="code-result__badge">
            <svg viewBox="0 0 80 80" width="96" height="96">
              <circle className="code-result__ring" cx="40" cy="40" r="34" pathLength="100" />
              {play.result === 'success'
                ? <path className="code-result__mark" d="M24 42 L35 53 L57 29" pathLength="100" />
                : <path className="code-result__mark" d="M28 28 L52 52 M52 28 L28 52" pathLength="100" />}
            </svg>
            {play.result === 'success' && Array.from({ length: 10 }, (_, index) => <i key={index} style={{ rotate: `${index * 36}deg` }} />)}
          </div>
        </div>
      )}
    </>
  );
}
