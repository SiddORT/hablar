import { Children, type ReactNode } from 'react';

// Emoji keep their own colours instead of being filled by the heading gradient.
const EMOJI = /(\p{Regional_Indicator}{2}|[#*0-9]\uFE0F?\u20E3|\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier}|[\u{E0020}-\u{E007F}]|\u200D\p{Extended_Pictographic})*)/u;

/** The logo-order rainbow for heading text. Styles live in index.css. */
export function Rainbow({ children }: { children: ReactNode }) {
  return (
    <span className="rainbow-text">
      {Children.map(children, (child) => typeof child !== 'string' ? child : child.split(EMOJI).map((part, i) =>
        i % 2 ? <span key={i} className="rainbow-text__emoji">{part}</span> : part))}
    </span>
  );
}
