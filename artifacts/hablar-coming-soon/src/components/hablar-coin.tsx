import { useEffect, useId, useState } from 'react';
import { getCoinDesign, type CoinDesign } from '@workspace/api-client-react';
import rainbowArrowCoin from '@/assets/coin-rainbow-arrow.webp';
import './welcome.css';

const LOGO_COLOURS = ['#a83237', '#a9255a', '#c4570f', '#c99a00', '#176644', '#24558c', '#633c81'];

export const COIN_DESIGNS: { value: CoinDesign; label: string }[] = [
  { value: 'gold', label: 'Current Gold' },
  { value: 'rainbow-ring', label: 'Rainbow Ring' },
  { value: 'petals', label: 'Colour Petals' },
  { value: 'glass', label: 'Glass Token' },
  { value: 'rainbow-arrow', label: 'Rainbow Arrow' },
];

export const asCoinDesign = (value: unknown): CoinDesign | null =>
  COIN_DESIGNS.find((design) => design.value === value)?.value ?? null;

// A speech bubble above the centre, its tail at the outer edge; turned seven times to make the flower.
const PETAL = 'M70.8 14.6A27 27 0 1 1 54.6 30.8L50 12Z';
const petalTurn = (index: number) => `rotate(${(index * 360) / 7} 80 80)`;

// The outline of the angled coin, in the pixels of the supplied artwork; the asset is a square crop of it at (84, 86), 1050 wide.
const ARROW_OUTLINE = 'M627 98C646.8 98.8 679 100.2 704.2 104.1C729.3 108 748.8 110.4 777.6 121.2C806.4 132.1 843.8 146.7 876.8 169C909.9 191.2 947.6 224.3 976 254.7C1004.4 285.1 1027.9 318.8 1047 351.5C1066.2 384.1 1080.9 415.3 1091.1 450.7C1101.3 486 1106 527.4 1108.3 563.3C1110.5 599.2 1108.9 631.5 1104.6 666.2C1100.3 700.9 1093.4 737.2 1082.6 771.5C1071.7 805.8 1057.5 840.5 1039.7 871.9C1021.9 903.4 999.9 932.9 976 960.1C952.1 987.2 924.8 1013.2 896.4 1034.8C868 1056.4 836.8 1076 805.8 1089.9C774.8 1103.8 741.9 1112.6 710.3 1118.1C678.6 1123.6 645.8 1124.6 616 1123C586.2 1121.3 559.4 1114.8 531.5 1108.3C503.5 1101.7 475.6 1094 448.2 1083.8C420.9 1073.6 394.1 1061.3 367.4 1047C340.6 1032.8 312.1 1018.3 287.8 998.1C263.5 977.9 241.9 951.5 221.7 925.8C201.4 900.1 181.9 872.1 166.5 843.8C151.2 815.4 139 785.8 129.8 755.6C120.6 725.4 114.9 692.9 111.4 662.5C108 632.1 107.4 602.5 109 573.1C110.6 543.7 113.7 516.6 121.2 486.2C128.8 455.8 139.6 421.7 154.3 390.7C169 359.6 188.4 328.2 209.4 300C230.4 271.9 253.7 244.9 280.4 221.7C307.2 198.4 338 177.2 369.8 160.4C401.7 143.7 435.6 131.4 471.5 121.2C507.4 111 559.4 103.1 585.4 99.2C611.3 95.3 607.2 97.2 627 98Z';
const ARROW_OUTLINE_FIT = `scale(${160 / 1050}) translate(-84 -86)`;
const SPARKLE = 'M0-9Q1.4-1.4 9 0Q1.4 1.4 0 9Q-1.4 1.4-9 0Q-1.4-1.4 0-9Z';
const SPARKLES = [{ x: 20, y: 24, scale: 1 }, { x: 144, y: 30, scale: .7 }, { x: 148, y: 130, scale: .9 }, { x: 18, y: 134, scale: .6 }];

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

function RainbowArrowArt() {
  return <image href={rainbowArrowCoin} width="160" height="160" />;
}

const ART = { gold: GoldArt, 'rainbow-ring': RainbowRingArt, petals: PetalsArt, glass: GlassArt, 'rainbow-arrow': RainbowArrowArt };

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
                : shown === 'rainbow-arrow'
                  ? <path d={ARROW_OUTLINE} transform={ARROW_OUTLINE_FIT} />
                  : <circle cx="80" cy="80" r="76" />}
            </clipPath>
          </defs>
          <Art id={id} />
          <g clipPath={`url(#${id}-clip)`}><rect className="hablar-coin__shine" x="-60" y="-20" width="34" height="200" fill="#fff" opacity=".45" transform="skewX(-20)" /></g>
          {shown === 'rainbow-arrow' && SPARKLES.map(({ x, y, scale }) => (
            <g key={`${x}-${y}`} transform={`translate(${x} ${y}) scale(${scale})`}>
              <path className="hablar-coin__sparkle" d={SPARKLE} fill="#fff6c7" stroke="#e2a400" strokeWidth="1" />
            </g>
          ))}
        </svg>
      )}
    </span>
  );
}
