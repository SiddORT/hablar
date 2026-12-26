import { useEffect, useRef, useState } from 'react';
import { Link } from 'wouter';
import { registerAgent, type AgentInput } from '@workspace/api-client-react';
import { ArrowLeft, ArrowUpRight, Check } from 'lucide-react';
import { AgentForm } from '@/components/agent-form';
import { BrandLogo } from '@/components/brand-logo';
import { PortalShell } from '@/components/portal-shell';
import listeningArt from '@/assets/agent-register-armchairs.webp';
import { Rainbow } from '@/components/rainbow-text';

export default function AgentRegisterPage() {
  const [confirmation, setConfirmation] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (!confirmation) return;
    heading.current?.focus();
    heading.current?.scrollIntoView({ block: 'center' });
  }, [confirmation]);

  async function register(input: AgentInput) {
    try {
      // The form only submits once the consent box is ticked.
      setConfirmation((await registerAgent({ ...input, consent: true })).message);
      return null;
    } catch (error) {
      const { status, data } = error as { status?: number; data?: { detail?: unknown } };
      if ((status === 409 || status === 422) && typeof data?.detail === 'string') return data.detail;
      if (status === 429) return 'Too many attempts. Please wait a little before trying again.';
      if (error instanceof TypeError) return 'The connection was interrupted, so we could not confirm your registration. Please try again.';
      return 'Your registration could not be saved. Please try again.';
    }
  }

  return (
    <PortalShell labelledBy="agent-register-heading" register>
      <div className="register-split">
        <div className="register-art">
          <img className="register-art__image" src={listeningArt} alt="Illustration of two empty armchairs and two steaming cups on a small table by an arched sunset window, with speech bubbles and plants" width={900} height={1200} />
          <Link href="/" className="register-logo" aria-label="HABLAR home" data-testid="link-home">
            <BrandLogo src={`${import.meta.env.BASE_URL}brand/hablar-logo-transparent.png`} alt="HABLAR — Your safe space to express" />
          </Link>
        </div>
        <div className={`agent-card${confirmation ? ' agent-card--confirmed' : ''}`}>
          <div className="register-intro">
            <span className="section-kicker">Agent portal</span>
            {confirmation ? (
              <h1 id="agent-register-heading" ref={heading} tabIndex={-1}><Rainbow>Registration received</Rainbow></h1>
            ) : (
              <>
                <h1 id="agent-register-heading"><Rainbow>Register as an agent</Rainbow></h1>
                <p>Tell us about yourself. Every field is needed unless marked optional.</p>
              </>
            )}
          </div>
          {confirmation ? (
            <div role="status">
              <div className="admin-check" aria-hidden="true"><Check size={24} /></div>
              <p data-testid="text-agent-confirmation">{confirmation}</p>
            </div>
          ) : (
            <AgentForm requireConsent twoStep onSubmit={register} actions={(saving) => (
              <button key="submit" type="submit" className="button-primary" disabled={saving} data-testid="button-register-agent">
                {saving ? 'Sending…' : 'Submit registration'} <ArrowUpRight size={17} aria-hidden="true" />
              </button>
            )} />
          )}
          <Link href="/portals" className="admin-back" data-testid="link-back-portals">
            <ArrowLeft size={16} aria-hidden="true" /> All portals
          </Link>
        </div>
      </div>
    </PortalShell>
  );
}
