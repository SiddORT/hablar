import { useCallback, useEffect, useRef, type ReactNode, type RefObject } from 'react';
import * as AlertPrimitive from '@radix-ui/react-alert-dialog';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { Power, type LucideIcon } from 'lucide-react';
import { Rainbow } from '@/components/rainbow-text';

export type DialogTone = 'add' | 'edit' | 'on' | 'off';

/** The shared heading of every admin modal: tinted icon, title and one line of context. */
export function DialogHeading({ icon: Icon, tone, title, children, alert = false }: {
  icon: LucideIcon; tone: DialogTone; title: string; children: ReactNode; alert?: boolean;
}) {
  const { Title, Description } = alert ? AlertPrimitive : DialogPrimitive;
  return (
    <div className="lm-head">
      <span className={`lm-icon lm-icon--${tone}`} aria-hidden="true"><Icon size={20} /></span>
      <div className="lm-head-text">
        <Title className="lm-dialog-title"><Rainbow>{title}</Rainbow></Title>
        <Description className="aw-muted lm-dialog-text">{children}</Description>
      </div>
    </div>
  );
}

/** Confirms an Activate or Deactivate. Nothing is sent until the confirm button is pressed. */
export function StatusDialog({ record, noun, note, saving, onCancel, onConfirm, onCloseFocus }: {
  record: { name: string; status: string } | null;
  noun: string;
  /** An extra consequence worth knowing before confirming. */
  note?: string;
  saving: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  onCloseFocus: () => void;
}) {
  // Keeps the wording steady while the dialog is closing and the record is already cleared.
  const last = useRef(record);
  if (record) last.current = record;
  const shown = record ?? last.current;
  const activating = shown?.status !== 'Active';
  const verb = activating ? 'Activate' : 'Deactivate';
  return (
    <AlertPrimitive.Root open={!!record} onOpenChange={(open) => { if (!open && !saving) onCancel(); }}>
      <AlertPrimitive.Portal>
        <AlertPrimitive.Overlay className="lm-overlay" />
        <AlertPrimitive.Content className="lm-dialog" data-testid="dialog-status"
          onCloseAutoFocus={(e) => { e.preventDefault(); onCloseFocus(); }}
          onEscapeKeyDown={(e) => { if (saving) e.preventDefault(); }}>
          <DialogHeading alert icon={Power} tone={activating ? 'on' : 'off'} title={`${verb} ${noun}?`}>
            <strong className="lm-strong">{shown?.name}</strong> will become <strong className="lm-strong">{activating ? 'Active' : 'Inactive'}</strong>.{note ? ` ${note}` : ''}
          </DialogHeading>
          <div className="lm-dialog-actions">
            <AlertPrimitive.Cancel asChild>
              <button type="button" className="aw-btn" disabled={saving} data-testid="button-cancel-status">Cancel</button>
            </AlertPrimitive.Cancel>
            <button type="button" className="aw-btn aw-btn--primary" disabled={saving} onClick={onConfirm} data-testid="button-confirm-status">
              {saving ? 'Saving…' : verb}
            </button>
          </div>
        </AlertPrimitive.Content>
      </AlertPrimitive.Portal>
    </AlertPrimitive.Root>
  );
}

/**
 * Returns focus to the control that opened a modal. After a save the list reloads and row
 * buttons are briefly disabled, so focus waits on the heading until the reload settles.
 */
export function useReturnFocus(loading: boolean, fallback: RefObject<HTMLElement | null>, heading: RefObject<HTMLElement | null>) {
  const waiting = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const el = waiting.current;
    if (loading || !el) return;
    waiting.current = null;
    if (document.activeElement !== heading.current && document.activeElement !== document.body) return;
    (el.isConnected ? el : fallback.current)?.focus();
  }, [loading, fallback, heading]);

  return useCallback((el: HTMLElement | null) => {
    requestAnimationFrame(() => {
      if (!el?.isConnected) { fallback.current?.focus(); return; }
      if (el.matches(':disabled')) { waiting.current = el; heading.current?.focus(); return; }
      el.focus();
    });
  }, [fallback, heading]);
}
