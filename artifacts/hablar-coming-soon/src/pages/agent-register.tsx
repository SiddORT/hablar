import { useEffect, useRef, useState } from 'react';
import { Link } from 'wouter';
import { registerAgent, type AgentInput } from '@workspace/api-client-react';
import { ArrowLeft, ArrowUpRight, Check } from 'lucide-react';
import { AgentForm } from '@/components/agent-form';
import { PortalShell } from '@/components/portal-shell';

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
      setConfirmation((await registerAgent(input)).message);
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
    <PortalShell labelledBy="agent-register-heading">
      <section className="agent-card">
        {confirmation ? (
          <div role="status">
            <div className="admin-check" aria-hidden="true"><Check size={24} /></div>
            <h1 id="agent-register-heading" ref={heading} tabIndex={-1}>Registration received</h1>
            <p data-testid="text-agent-confirmation">{confirmation}</p>
          </div>
        ) : (
          <>
            <span className="section-kicker">Agent portal</span>
            <h1 id="agent-register-heading">Register as an agent</h1>
            <p>Tell us about yourself. Every field is needed unless marked optional.</p>
            <AgentForm onSubmit={register} actions={(saving) => (
              <button type="submit" className="button-primary" disabled={saving} data-testid="button-register-agent">
                {saving ? 'Sending…' : 'Submit registration'} <ArrowUpRight size={17} aria-hidden="true" />
              </button>
            )} />
          </>
        )}
        <Link href="/portals" className="admin-back" data-testid="link-back-portals">
          <ArrowLeft size={16} aria-hidden="true" /> All portals
        </Link>
      </section>
    </PortalShell>
  );
}
