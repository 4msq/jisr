import React from 'react';
import { AlertCircle, Lock, RefreshCw, WifiOff, Loader2 } from 'lucide-react';

interface StateBoxProps {
  kind: 'loading' | 'offline' | 'permission' | 'error';
  title: string;
  reason?: string;
  actionLabel?: string;
  onAction?: () => void;
  secondaryLabel?: string;
  onSecondary?: () => void;
}

export const StateBox: React.FC<StateBoxProps> = ({
  kind,
  title,
  reason,
  actionLabel,
  onAction,
  secondaryLabel,
  onSecondary,
}) => {
  const Icon =
    kind === 'loading'
      ? Loader2
      : kind === 'offline'
        ? WifiOff
        : kind === 'permission'
          ? Lock
          : AlertCircle;

  return (
    <div className={`state-box ${kind}`} role="status">
      <div className="row" style={{ gap: 10 }}>
        <span className={`state-box-icon ${kind}`}>
          <Icon size={18} className={kind === 'loading' ? 'spin-icon' : undefined} />
        </span>
        <strong>{title}</strong>
      </div>
      {reason && <div className="muted">{reason}</div>}
      {(actionLabel || secondaryLabel) && (
        <div className="row" style={{ flexWrap: 'wrap' }}>
          {actionLabel && onAction && (
            <button type="button" className="btn btn-primary btn-sm" onClick={onAction}>
              <RefreshCw size={15} />
              <span>{actionLabel}</span>
            </button>
          )}
          {secondaryLabel && onSecondary && (
            <button type="button" className="btn btn-secondary btn-sm" onClick={onSecondary}>
              <span>{secondaryLabel}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
};
