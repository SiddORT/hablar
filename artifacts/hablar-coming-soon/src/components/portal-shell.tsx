import './panel-theme.css';
import type { ReactNode } from 'react';
import { Link } from 'wouter';
import { BrandLogo } from '@/components/brand-logo';

export function PortalShell({ children, labelledBy, admin = false, register = false, bar }: {
  children: ReactNode; labelledBy: string; admin?: boolean; register?: boolean;
  /** A signed-in panel's navigation bar, shown in place of the centred logo. */
  bar?: ReactNode;
}) {
  return (
    <div className={`portal-page${admin ? ' portal-page--admin' : ''}${register ? ' portal-page--register' : ''}${bar ? ' portal-page--panel' : ''}`}>
      {bar}
      {!admin && !register && !bar && <header className="portal-top">
        <Link href="/" className="brand-mini portal-brand" aria-label="HABLAR home" data-testid="link-home">
          <BrandLogo src={`${import.meta.env.BASE_URL}brand/hablar-logo-transparent.png`} alt="HABLAR — Your safe space to express" />
        </Link>
      </header>}
      <main className="portal-main" id="portal-main" tabIndex={-1} aria-labelledby={labelledBy}>
        {children}
      </main>
      <footer className="portal-foot">
        <p>Copyright © 2026 HABLAR</p>
        <Link href="/privacy">Privacy Policy</Link>
      </footer>
    </div>
  );
}
