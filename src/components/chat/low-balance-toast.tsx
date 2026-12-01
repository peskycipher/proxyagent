import { fmt } from "@/lib/payment-display";

/**
 * Low-balance banner: full-width bar at the top of the chat container,
 * shown once per session while the balance is `low` or `spent`. Shows the
 * server-fed remaining time exactly as the heartbeat and purchases report it,
 * so it cannot drift from the sidebar chip. Text + purchase button are
 * centered; the close button sits at the end. The purchase button opens the
 * in-chat buy-credits modal (no navigation).
 */
export default function LowBalanceToast({
  balance,
  onBuy,
  onDismiss,
}: {
  /** Server-fed remaining seconds. */
  balance: number;
  onBuy: () => void;
  onDismiss: () => void;
}) {
  return (
    <div className="balance-banner" role="alert" aria-live="polite">
      <div className="balance-banner-spacer" />
      <div className="balance-banner-center">
        {/* Warning: filled amber triangle with an ! in the centre. */}
        <svg className="warning-icon" width="18" height="18" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
          <path d="M7.14 2.28a1 1 0 0 1 1.72 0l5.9 10.22a1 1 0 0 1-.86 1.5H2.1a1 1 0 0 1-.86-1.5L7.14 2.28Z" fill="#f59e0b" />
          <rect x="7.42" y="5.6" width="1.16" height="4" rx="0.58" fill="#1a1a1a" />
          <circle cx="8" cy="11.3" r="0.75" fill="#1a1a1a" />
        </svg>
        <span className="toast-text error">
          You have <span className="toast-time">{fmt(balance)}</span> time remaining.
        </span>
        <button type="button" className="btn btn-primary btn-toast" onClick={onBuy}>
          Purchase more time
        </button>
      </div>
      <div className="balance-banner-end">
        <button type="button" className="modal-x" aria-label="Dismiss" onClick={onDismiss}>
          ✕
        </button>
      </div>
    </div>
  );
}
