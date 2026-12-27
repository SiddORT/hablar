import { useEffect, useRef, useState, type FormEvent } from 'react';
import { getCoinDesignSetting, updateCoinDesignSetting, type CoinDesign } from '@workspace/api-client-react';
import { asCoinDesign, COIN_DESIGNS, HablarCoin } from '@/components/hablar-coin';
import { notify } from '@/hooks/use-toast';

const statusOf = (error: unknown) => (error as { status?: unknown } | null)?.status;

export function CoinDesignPicker({ onAuthLost }: { onAuthLost: (message: string) => void }) {
  const [saved, setSaved] = useState<CoinDesign | null>(null);
  const [draft, setDraft] = useState<CoinDesign | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [tick, setTick] = useState(0);
  const [saving, setSaving] = useState(false);
  const authRef = useRef(onAuthLost);
  authRef.current = onAuthLost;

  useEffect(() => {
    const ctrl = new AbortController();
    setLoadError(false);
    getCoinDesignSetting({ credentials: 'same-origin', cache: 'no-store', signal: ctrl.signal })
      .then((data) => {
        if (ctrl.signal.aborted) return;
        const design = asCoinDesign(data?.design);
        if (!design) { setLoadError(true); return; }
        setSaved(design);
        setDraft(design);
      })
      .catch((error) => {
        if (ctrl.signal.aborted) return;
        if (statusOf(error) === 401) authRef.current('You were signed out. Please sign in again.');
        else setLoadError(true);
      });
    return () => ctrl.abort();
  }, [tick]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || saving) return;
    setSaving(true);
    try {
      const result = await updateCoinDesignSetting({ design: draft }, { headers: { 'X-Hablar-Intent': 'admin' }, credentials: 'same-origin' });
      setSaved(result.design);
      notify('success', result.changed ? 'Coin design saved.' : 'No change. That coin design is already in use.');
    } catch (error) {
      if (statusOf(error) === 401) { onAuthLost('Your session ended. Please sign in again.'); return; }
      notify('error', 'The coin design could not be saved. Please try again.');
    } finally {
      setSaving(false);
    }
  }

  if (!draft) {
    return loadError ? (
      <div className="aw-state" role="alert">
        <p>We could not load the coin design.</p>
        <button type="button" className="aw-btn" onClick={() => setTick((t) => t + 1)}>Try again</button>
      </div>
    ) : <p className="aw-muted" role="status">Loading coin design…</p>;
  }

  return (
    <form className="aw-coin-picker" onSubmit={save}>
      <fieldset disabled={saving}>
        <legend>Coin design</legend>
        <div className="aw-coin-options">
          {COIN_DESIGNS.map(({ value, label }) => (
            <label key={value} className="aw-coin-option" data-testid={`option-coin-${value}`}>
              <HablarCoin size={104} design={value} />
              <span className="aw-coin-option-name">
                <input type="radio" name="coin-design" value={value} checked={draft === value} onChange={() => setDraft(value)} />
                {label}
              </span>
              {saved === value && <span className="cm-badge cm-badge--default">In use</span>}
            </label>
          ))}
        </div>
      </fieldset>
      <button type="submit" className="aw-btn aw-btn--primary" disabled={saving} data-testid="button-save-coin-design">{saving ? 'Saving…' : 'Save coin design'}</button>
    </form>
  );
}
