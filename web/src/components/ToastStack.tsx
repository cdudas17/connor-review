import { CheckCircleFillIcon } from '@primer/octicons-react';
import type { Toast } from '../hooks/useToasts.js';

interface Props {
  toasts: Toast[];
  onDismiss: (id: number) => void;
}

export function ToastStack({ toasts, onDismiss }: Props) {
  const checks = toasts.filter((t) => t.kind === 'approved');
  const rest = toasts.filter((t) => t.kind !== 'approved');
  return (
    <>
      {checks.length > 0 && (
        <div className="toast-check" role="status" aria-label={checks[checks.length - 1].message} title={checks[checks.length - 1].message}>
          <CheckCircleFillIcon size={28} />
        </div>
      )}
      {rest.length > 0 && (
        <div className="toast-stack" aria-live="polite">
          {rest.map((t) => (
            <div key={t.id} className={`toast toast-${t.kind}`} role="status">
              <span className="toast-message">{t.message}</span>
              <button type="button" onClick={() => onDismiss(t.id)} aria-label="Dismiss" className="toast-dismiss">×</button>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
