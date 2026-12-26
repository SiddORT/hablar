import {
  Toast,
  ToastClose,
  ToastDescription,
  ToastProvider,
  ToastTitle,
  ToastViewport,
} from '@/components/ui/toast';
import { useToast } from '@/hooks/use-toast';
import { CircleAlert, CircleCheck, Info } from 'lucide-react';

const KINDS = {
  success: { icon: CircleCheck, label: 'Success:' },
  error: { icon: CircleAlert, label: 'Error:' },
  info: { icon: Info, label: 'Notice:' },
};

export function Toaster() {
  const { toasts } = useToast();

  return (
    <ToastProvider>
      {toasts.map(function ({ id, kind = 'info', title, description, action, ...props }) {
        const { icon: Icon, label } = KINDS[kind];
        return (
          <Toast key={id} {...props} className={`hb-toast hb-toast--${kind}`} data-testid={`toast-${kind}`}>
            <span className="hb-toast-icon" aria-hidden="true"><Icon size={18} /></span>
            <div className="hb-toast-body">
              <span className="visually-hidden">{label} </span>
              {title && <ToastTitle>{title}</ToastTitle>}
              {description && (
                <ToastDescription>{description}</ToastDescription>
              )}
            </div>
            {action}
            <ToastClose className="hb-toast-close" aria-label="Dismiss notification" />
          </Toast>
        );
      })}
      <ToastViewport className="hb-toasts" />
    </ToastProvider>
  );
}
