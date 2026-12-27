import type { ReactNode } from 'react';
import type { CoinDesign } from '@workspace/api-client-react';
import { HablarCoin } from '@/components/hablar-coin';
import { Rainbow } from '@/components/rainbow-text';
import './welcome.css';

/** Shown once a registration is saved. Coins are for callers, and only when some were credited. */
export function WelcomeCelebration({ coins = 0, design, children }: { coins?: number; design?: CoinDesign; children: ReactNode }) {
  return (
    <div className="welcome" role="status" data-testid="status-welcome">
      <div className="welcome__confetti" aria-hidden="true">
        {Array.from({ length: 24 }, (_, index) => (
          <i key={index} style={{ left: `${(index * 41) % 100}%`, animationDelay: `${(index % 8) * 0.12}s` }} />
        ))}
      </div>
      <h2 className="welcome__title"><Rainbow>Welcome to HABLAR</Rainbow></h2>
      {coins > 0 && (
        <div className="welcome__coins">
          <HablarCoin design={design} />
          <p className="welcome__count" data-testid="text-welcome-coins"><strong>+{coins.toLocaleString('en-IN')}</strong> HABLAR {coins === 1 ? 'coin' : 'coins'}</p>
        </div>
      )}
      {children}
    </div>
  );
}
