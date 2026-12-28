import { useRef, type ReactNode, type RefObject } from 'react';
import { Link } from 'wouter';
import { Bell, KeyRound, LogOut, Monitor, UserRound } from 'lucide-react';
import { BrandLogo } from '@/components/brand-logo';
import { PortalShell } from '@/components/portal-shell';
import { Rainbow } from '@/components/rainbow-text';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import './agent-panel.css';

export const AGENT_HOME = '/portals/agent';
export type AgentView = 'home' | 'training' | 'tests' | 'sessions' | 'profile';

/** The signed-in agent's page frame: a top navigation bar with the account menu, then the content. */
export function AgentPanel({ children, view, labelledBy, profileRef, signingOut, onChangePassword, onSignOut }: {
  children: ReactNode;
  view: AgentView;
  labelledBy: string;
  /** The profile button, so a dialog opened from its menu can hand focus back. */
  profileRef: RefObject<HTMLButtonElement | null>;
  signingOut: boolean;
  onChangePassword: () => void;
  onSignOut: () => void;
}) {
  const openingDialog = useRef(false);
  const current = (name: AgentView) => (view === name ? 'page' as const : undefined);
  return (
    <PortalShell labelledBy={labelledBy} bar={
      <header className="ap-bar">
        <nav className="ap-bar__inner" aria-label="Agent panel">
          <Link href="/" className="ap-logo" aria-label="HABLAR home" data-testid="link-home">
            <BrandLogo src={`${import.meta.env.BASE_URL}brand/hablar-logo-transparent.png`} alt="HABLAR — Your safe space to express" />
          </Link>
          <Link href={`${AGENT_HOME}/training`} className="ap-link" aria-current={current('training')} data-testid="link-agent-training">
            Training
          </Link>
          <Link href={`${AGENT_HOME}/tests`} className="ap-link" aria-current={current('tests')} data-testid="link-agent-tests">
            Tests
          </Link>
          <span className="ap-status" role="status">{signingOut ? 'Signing out…' : ''}</span>
          <Popover>
            <PopoverTrigger asChild>
              <button type="button" className="ap-icon" aria-label="Notifications" data-testid="button-agent-notifications">
                <Bell size={20} aria-hidden="true" />
              </button>
            </PopoverTrigger>
            <PopoverContent align="end" sideOffset={8} collisionPadding={8} className="ap-notifications"
              aria-labelledby="ap-notifications-heading" data-testid="panel-agent-notifications">
              <h2 id="ap-notifications-heading"><Rainbow>Notifications</Rainbow></h2>
              <p>No notifications yet</p>
            </PopoverContent>
          </Popover>
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <button ref={profileRef} type="button" className="ap-icon ap-profile" aria-label="Account menu" data-testid="button-agent-profile">
                <UserRound size={20} aria-hidden="true" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" sideOffset={8} collisionPadding={8} className="ap-menu"
              // The dialog takes focus itself, so the menu must not pull it back to the button.
              onCloseAutoFocus={(event) => { if (openingDialog.current) event.preventDefault(); openingDialog.current = false; }}>
              <DropdownMenuItem asChild className="aw-menu-item">
                <Link href={`${AGENT_HOME}/profile`} aria-current={current('profile')} data-testid="menu-agent-profile">
                  <UserRound aria-hidden="true" /> My profile
                </Link>
              </DropdownMenuItem>
              <DropdownMenuItem asChild className="aw-menu-item">
                <Link href={`${AGENT_HOME}/sessions`} aria-current={current('sessions')} data-testid="menu-agent-sessions">
                  <Monitor aria-hidden="true" /> Sessions
                </Link>
              </DropdownMenuItem>
              <DropdownMenuItem className="aw-menu-item" data-testid="menu-agent-change-password"
                onSelect={() => { openingDialog.current = true; onChangePassword(); }}>
                <KeyRound aria-hidden="true" /> Change password
              </DropdownMenuItem>
              <DropdownMenuItem className="aw-menu-item" disabled={signingOut} onSelect={onSignOut} data-testid="button-agent-logout">
                <LogOut aria-hidden="true" /> {signingOut ? 'Signing out…' : 'Sign out'}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </nav>
      </header>
    }>
      {children}
    </PortalShell>
  );
}
