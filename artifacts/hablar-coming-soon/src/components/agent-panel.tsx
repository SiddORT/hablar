import { useRef, type ReactNode, type RefObject } from 'react';
import { Link } from 'wouter';
import { KeyRound, LogOut, UserRound } from 'lucide-react';
import { BrandLogo } from '@/components/brand-logo';
import { PortalShell } from '@/components/portal-shell';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import './agent-panel.css';

/** The signed-in agent's page frame: a top navigation bar with the account menu, then the content. */
export function AgentPanel({ children, labelledBy, profileRef, signingOut, onChangePassword, onSignOut }: {
  children: ReactNode;
  labelledBy: string;
  /** The profile button, so a dialog opened from its menu can hand focus back. */
  profileRef: RefObject<HTMLButtonElement | null>;
  signingOut: boolean;
  onChangePassword: () => void;
  onSignOut: () => void;
}) {
  const openingDialog = useRef(false);
  return (
    <PortalShell labelledBy={labelledBy} bar={
      <header className="ap-bar">
        <nav className="ap-bar__inner" aria-label="Agent panel">
          <Link href="/" className="ap-logo" aria-label="HABLAR home" data-testid="link-home">
            <BrandLogo src={`${import.meta.env.BASE_URL}brand/hablar-logo-transparent.png`} alt="HABLAR — Your safe space to express" />
          </Link>
          {signingOut && <span className="ap-status" role="status">Signing out…</span>}
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <button ref={profileRef} type="button" className="ap-profile" aria-label="Account menu" data-testid="button-agent-profile">
                <UserRound size={20} aria-hidden="true" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" sideOffset={8} collisionPadding={8} className="ap-menu"
              // The dialog takes focus itself, so the menu must not pull it back to the button.
              onCloseAutoFocus={(event) => { if (openingDialog.current) event.preventDefault(); openingDialog.current = false; }}>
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
