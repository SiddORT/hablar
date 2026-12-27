import { useEffect, useId, useState } from 'react';
import { getCoinDesign, type CoinDesign } from '@workspace/api-client-react';
import './welcome.css';

const LOGO_COLOURS = ['#a83237', '#a9255a', '#c4570f', '#c99a00', '#176644', '#24558c', '#633c81'];

export const COIN_DESIGNS: { value: CoinDesign; label: string }[] = [
  { value: 'gold', label: 'Current Gold' },
  { value: 'rainbow-ring', label: 'Rainbow Ring' },
  { value: 'petals', label: 'Colour Petals' },
  { value: 'glass', label: 'Glass Token' },
];

export const asCoinDesign = (value: unknown): CoinDesign | null =>
  COIN_DESIGNS.find((design) => design.value === value)?.value ?? null;

// A speech bubble above the centre, its tail at the outer edge; turned seven times to make the flower.
const PETAL = 'M70.8 14.6A27 27 0 1 1 54.6 30.8L50 12Z';
const petalTurn = (index: number) => `rotate(${(index * 360) / 7} 80 80)`;

type ArtProps = { id: string };

function GoldArt({ id }: ArtProps) {
  return (
    <>
      <defs>
        <linearGradient id={`${id}-rim`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#fff1b0" /><stop offset=".45" stopColor="#e2a400" /><stop offset="1" stopColor="#8a5a00" />
        </linearGradient>
        <radialGradient id={`${id}-face`} cx=".35" cy=".3" r=".8">
          <stop offset="0" stopColor="#fff6c7" /><stop offset=".55" stopColor="#f6c945" /><stop offset="1" stopColor="#c98f0a" />
        </radialGradient>
        <path id={`${id}-top`} d="M 31 80 A 49 49 0 0 1 129 80" />
        <path id={`${id}-bottom`} d="M 23 80 A 57 57 0 0 0 137 80" />
      </defs>
      <circle cx="80" cy="80" r="78" fill={`url(#${id}-rim)`} />
      <circle cx="80" cy="80" r="72" fill="none" stroke="#8a5a00" strokeWidth="5" strokeDasharray="2 4" opacity=".55" />
      <circle cx="80" cy="80" r="66" fill={`url(#${id}-face)`} />
      {LOGO_COLOURS.map((colour, index) => (
        <circle key={colour} cx="80" cy="80" r="39" fill="none" stroke={colour} strokeWidth="5" pathLength="700"
          strokeDasharray="90 610" strokeDashoffset={-index * 100} strokeLinecap="round" />
      ))}
      <path d="M80 55c-15 0-26 9-26 22 0 7 3 12 8 16l-3 13 14-8c2 .5 4 .7 7 .7 15 0 26-9 26-22S95 55 80 55z" fill="#4a2d00" />
      <text x="80" y="87" textAnchor="middle" fontFamily="Montserrat, sans-serif" fontSize="27" fontWeight="800" fill="#ffe58a">H</text>
      <g fontFamily="Montserrat, sans-serif" fontWeight="800" fill="#5c3b00" textAnchor="middle">
        <text fontSize="14" letterSpacing="3"><textPath href={`#${id}-top`} startOffset="50%">HABLAR</textPath></text>
        <text fontSize="11" letterSpacing="4"><textPath href={`#${id}-bottom`} startOffset="50%">COIN</textPath></text>
      </g>
    </>
  );
}

function RainbowRingArt({ id }: ArtProps) {
  return (
    <>
      <defs>
        <radialGradient id={`${id}-pearl`} cx=".38" cy=".32" r=".75">
          <stop offset="0" stopColor="#ffffff" /><stop offset=".65" stopColor="#f8f5fc" /><stop offset="1" stopColor="#ddd6ea" />
        </radialGradient>
      </defs>
      <g transform="rotate(-90 80 80)">
        {LOGO_COLOURS.map((colour, index) => (
          <circle key={colour} cx="80" cy="80" r="63" fill="none" stroke={colour} strokeWidth="30" pathLength="700"
            strokeDasharray="100 600" strokeDashoffset={-index * 100} />
        ))}
      </g>
      <circle cx="80" cy="80" r="76.5" fill="none" stroke="#fff" strokeWidth="1.5" opacity=".6" />
      <circle cx="80" cy="80" r="49" fill={`url(#${id}-pearl)`} stroke="#fff" strokeWidth="3" />
      <text x="80" y="102" textAnchor="middle" fontFamily="Montserrat, sans-serif" fontSize="62" fontWeight="800" fill="#3d1d66">H</text>
    </>
  );
}

function PetalsArt() {
  return (
    <>
      {LOGO_COLOURS.map((colour, index) => (
        <path key={colour} d={PETAL} transform={petalTurn(index)} fill={colour} fillOpacity=".88" stroke="#fff" strokeWidth="2" strokeLinejoin="round" />
      ))}
      <circle cx="80" cy="80" r="21" fill="#3d1d66" stroke="#fff" strokeWidth="3" />
      <text x="80" y="90" textAnchor="middle" fontFamily="Montserrat, sans-serif" fontSize="28" fontWeight="800" fill="#fff">H</text>
    </>
  );
}

function GlassArt({ id }: ArtProps) {
  return (
    <>
      <defs>
        <linearGradient id={`${id}-spectrum`} x1=".1" y1=".05" x2=".9" y2=".95">
          {LOGO_COLOURS.map((colour, index) => <stop key={colour} offset={index / 6} stopColor={colour} />)}
        </linearGradient>
        <linearGradient id={`${id}-gloss`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#fff" stopOpacity=".75" /><stop offset="1" stopColor="#fff" stopOpacity="0" />
        </linearGradient>
      </defs>
      <circle cx="80" cy="80" r="78" fill={`url(#${id}-spectrum)`} fillOpacity=".82" stroke={`url(#${id}-spectrum)`} strokeWidth="3" />
      <circle cx="80" cy="80" r="66" fill="#fff" fillOpacity=".12" stroke="#fff" strokeOpacity=".7" strokeWidth="2" />
      <ellipse cx="80" cy="45" rx="52" ry="29" fill={`url(#${id}-gloss)`} />
      <path d="M32 114A60 60 0 0 0 128 114" fill="none" stroke="#fff" strokeOpacity=".55" strokeWidth="4" strokeLinecap="round" />
      <text x="80" y="104" textAnchor="middle" fontFamily="Montserrat, sans-serif" fontSize="68" fontWeight="800" fill="#fff"
        stroke="#2b0f45" strokeOpacity=".4" strokeWidth="6" strokeLinejoin="round" style={{ paintOrder: 'stroke' }}>H</text>
    </>
  );
}

const ART = { gold: GoldArt, 'rainbow-ring': RainbowRingArt, petals: PetalsArt, glass: GlassArt };

/** The saved design; null until it is known, so one coin never turns into another on screen. */
function useSavedDesign(skip: boolean, refreshKey: number): CoinDesign | null {
  const [saved, setSaved] = useState<CoinDesign | null>(null);
  useEffect(() => {
    if (skip) return;
    let mounted = true;
    const ctrl = new AbortController();
    const timeout = window.setTimeout(() => ctrl.abort(), 4000);
    getCoinDesign({ cache: 'no-store', signal: ctrl.signal })
      .then((data) => {
        if (mounted) setSaved((current) => data?.available === false
          ? current ?? 'gold'
          : asCoinDesign(data?.design) ?? current ?? 'gold');
      })
      .catch(() => { if (mounted) setSaved((current) => current ?? 'gold'); })
      .finally(() => window.clearTimeout(timeout));
    return () => { mounted = false; window.clearTimeout(timeout); ctrl.abort(); };
  }, [skip, refreshKey]);
  return saved;
}

/** The HABLAR coin in the saved design, or in the one given. Decorative. */
export function HablarCoin({ size = 148, design, refreshKey = 0 }: { size?: number; design?: CoinDesign; refreshKey?: number }) {
  const id = useId().replace(/:/g, '');
  const saved = useSavedDesign(design !== undefined, refreshKey);
  const shown = design ?? saved;
  const Art = shown && ART[shown];
  return (
    <span className={shown ? 'hablar-coin' : 'hablar-coin-slot'} style={{ width: size, height: size }}
      aria-hidden="true" data-testid="hablar-coin" data-design={shown ?? undefined}>
      {Art && (
        <svg viewBox="0 0 160 160" width={size} height={size}>
          <defs>
            <clipPath id={`${id}-clip`}>
              {shown === 'petals'
                ? LOGO_COLOURS.map((colour, index) => <path key={colour} d={PETAL} transform={petalTurn(index)} />)
                : <circle cx="80" cy="80" r="76" />}
            </clipPath>
          </defs>
          <Art id={id} />
          <g clipPath={`url(#${id}-clip)`}><rect className="hablar-coin__shine" x="-60" y="-20" width="34" height="200" fill="#fff" opacity=".45" transform="skewX(-20)" /></g>
        </svg>
      )}
    </span>
  );
}
