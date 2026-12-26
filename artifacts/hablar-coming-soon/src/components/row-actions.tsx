import { useRef } from 'react';
import { ChevronDown, RefreshCw, type LucideIcon } from 'lucide-react';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';

export type RowAction = {
  id: string;
  /** Visible text. While `busy`, describe the progress, e.g. "Saving…". */
  label: string;
  ariaLabel: string;
  icon: LucideIcon;
  tone: 'events' | 'edit' | 'off' | 'on';
  testId: string;
  busy?: boolean;
  /** `origin` is the control to return focus to, for actions that open a dialog. */
  onSelect: (origin: HTMLElement) => void;
};

type Props = { actions: RowAction[]; disabled: boolean; menuLabel: string; menuTestId: string };

/** Table row actions: up to two stay as buttons; more are grouped in one menu. */
export function RowActions({ actions, disabled, menuLabel, menuTestId }: Props) {
  const trigger = useRef<HTMLButtonElement>(null);
  const chosen = useRef<RowAction | null>(null);

  if (actions.length <= 2) {
    return (
      <div className="lm-actions">
        {actions.map(({ id, label, ariaLabel, icon: Icon, tone, testId, busy, onSelect }) => (
          <button key={id} type="button" className={`aw-btn aw-btn--sm aw-act aw-act--${tone}`} disabled={disabled}
            onClick={(e) => onSelect(e.currentTarget)} aria-label={ariaLabel} data-testid={testId}>
            <Icon size={14} aria-hidden="true" className={busy ? 'aw-spin' : undefined} />
            <span className="lm-lbl">{label}</span>
          </button>
        ))}
      </div>
    );
  }

  const progress = actions.find((action) => action.busy)?.label;
  return (
    <div className="lm-actions">
      <DropdownMenu>
        {/* aria-disabled rather than disabled, so the button keeps focus while its action runs. */}
        <DropdownMenuTrigger asChild disabled={disabled}>
          <button ref={trigger} type="button" className="aw-btn aw-btn--sm ra-trigger" disabled={false} aria-disabled={disabled}
            aria-label={progress ? `${progress} ${menuLabel}` : menuLabel} data-testid={menuTestId}>
            {progress && <RefreshCw size={14} aria-hidden="true" className="aw-spin" />}
            {/* Progress stays visible on phones, where the idle label is hidden. */}
            <span className={progress ? undefined : 'lm-lbl'}>{progress ?? 'Actions'}</span>
            <ChevronDown size={14} aria-hidden="true" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" collisionPadding={8} className="ra-menu"
          // Run the action once the menu has closed, so a dialog it opens does not compete for focus.
          onCloseAutoFocus={() => {
            const action = chosen.current;
            chosen.current = null;
            if (action && trigger.current) action.onSelect(trigger.current);
          }}>
          {actions.map((action) => (
            <DropdownMenuItem key={action.id} className={`aw-menu-item ra-item ra-item--${action.tone}`} disabled={disabled}
              onSelect={() => { chosen.current = action; }} aria-label={action.ariaLabel} data-testid={action.testId}>
              <action.icon aria-hidden="true" />
              {action.label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
