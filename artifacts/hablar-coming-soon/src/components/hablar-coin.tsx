import { useId } from 'react';
import './welcome.css';

const LOGO_COLOURS = ['#a83237', '#a9255a', '#c4570f', '#c99a00', '#176644', '#24558c', '#633c81'];

/** The HABLAR coin: a gold coin with the logo's colours around a speech bubble. Decorative. */
export function HablarCoin({ size = 148 }: { size?: number }) {
  const id = useId().replace(/:/g, '');
  return (
    <span className="hablar-coin" style={{ width: size, height: size }} aria-hidden="true" data-testid="hablar-coin">
      <svg viewBox="0 0 160 160" width={size} height={size}>
        <defs>
          <linearGradient id={`${id}-rim`} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#fff1b0" /><stop offset=".45" stopColor="#e2a400" /><stop offset="1" stopColor="#8a5a00" />
          </linearGradient>
          <radialGradient id={`${id}-face`} cx=".35" cy=".3" r=".8">
            <stop offset="0" stopColor="#fff6c7" /><stop offset=".55" stopColor="#f6c945" /><stop offset="1" stopColor="#c98f0a" />
          </radialGradient>
          <path id={`${id}-top`} d="M 31 80 A 49 49 0 0 1 129 80" />
          <path id={`${id}-bottom`} d="M 23 80 A 57 57 0 0 0 137 80" />
          <clipPath id={`${id}-clip`}><circle cx="80" cy="80" r="76" /></clipPath>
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
        <g clipPath={`url(#${id}-clip)`}><rect className="hablar-coin__shine" x="-60" y="-20" width="34" height="200" fill="#fff" opacity=".45" transform="skewX(-20)" /></g>
      </svg>
    </span>
  );
}
