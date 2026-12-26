import { Link } from 'wouter';
import { ArrowUpRight, Headphones, MessageCircle, ShieldCheck } from 'lucide-react';
import { PortalShell } from '@/components/portal-shell';
import { Rainbow } from '@/components/rainbow-text';

export default function PortalsPage() {
  return (
    <PortalShell labelledBy="portals-heading">
      <div className="portal-intro">
        <span className="section-kicker">HABLAR portals</span>
        <h1 id="portals-heading"><Rainbow>Choose your <span>doorway</span></Rainbow></h1>
        <p>Each person who helps HABLAR listen will have their own space. For now, three doors are open.</p>
      </div>
      <ul className="portal-grid" role="list">
        <li className="portal-card portal-card--open" data-testid="card-portal-admin">
          <span className="portal-card__icon" aria-hidden="true"><ShieldCheck size={22} /></span>
          <h2><Rainbow>Admin</Rainbow></h2>
          <p>Sign in to look after the HABLAR space.</p>
          <Link href="/admin" className="button-primary portal-card__action" data-testid="link-portal-admin">
            Go to Admin sign in <ArrowUpRight size={17} aria-hidden="true" />
          </Link>
        </li>
        <li className="portal-card" data-testid="card-portal-agent">
          <span className="portal-card__icon" aria-hidden="true"><Headphones size={22} /></span>
          <h2><Rainbow>Agent</Rainbow></h2>
          <p>A place for our listeners to settle in before each conversation.</p>
          <Link href="/portals/agent-login" className="button-primary portal-card__action" data-testid="link-portal-agent-login">
            Agent sign in <ArrowUpRight size={17} aria-hidden="true" />
          </Link>
          <Link href="/portals/agent-registration" className="admin-back portal-card__more" data-testid="link-portal-agent">
            Register as an agent <ArrowUpRight size={17} aria-hidden="true" />
          </Link>
        </li>
        <li className="portal-card" data-testid="card-portal-caller">
          <span className="portal-card__icon" aria-hidden="true"><MessageCircle size={22} /></span>
          <h2><Rainbow>Caller</Rainbow></h2>
          <p>Register with your email to join HABLAR as a caller.</p>
          <Link href="/portals/caller-login" className="button-primary portal-card__action" data-testid="link-portal-caller-login">
            Caller sign in <ArrowUpRight size={17} aria-hidden="true" />
          </Link>
          <Link href="/portals/caller-registration" className="admin-back portal-card__more" data-testid="link-portal-caller">
            Register as a caller <ArrowUpRight size={17} aria-hidden="true" />
          </Link>
        </li>
      </ul>
    </PortalShell>
  );
}
