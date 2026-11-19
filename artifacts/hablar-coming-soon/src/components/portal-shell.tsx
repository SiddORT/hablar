import type { ReactNode } from 'react';
import { Link } from 'wouter';
import { BrandLogo } from '@/components/brand-logo';
import { ThemeSelector } from '@/components/theme-selector';

export function PortalShell({ children, labelledBy }: { children: ReactNode; labelledBy: string }) {
  return (
    <div className="portal-page">
      <header className="portal-top">
        <Link href="/" className="brand-mini portal-brand" aria-label="HABLAR home" data-testid="link-home">
          <BrandLogo src={`${import.meta.env.BASE_URL}brand/hablar-logo-transparent.png`} alt="HABLAR — Your safe space to express" />
        </Link>
        <ThemeSelector />
      </header>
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
