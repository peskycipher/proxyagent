import { useEffect } from "react";
import PurchaseCard from "@/components/payment/purchase-card";
import type { Tier } from "@/lib/payment-display";

/**
 * Buy-credits modal: the portal's payment card, rendered over the chat page
 * so the user can purchase without leaving their thread. The chat page
 * passes server-computed tiers/coins (same pricing as the portal).
 */
export default function BuyCreditsModal({
  tiers,
  coins,
  onBalanceUpdate,
  onClose,
}: {
  tiers: Tier[];
  coins: string[];
  onBalanceUpdate: (seconds: number) => void;
  onClose: () => void;
}) {
  // Close on Escape.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div
      className="modal-overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal modal-wide" role="dialog" aria-modal="true" aria-label="Buy time credits">
        <div className="modal-card-head">
          <div className="modal-title">Buy time credits</div>
          <button type="button" className="modal-x" aria-label="Close" onClick={onClose}>
            ✕
          </button>
        </div>
        {/* The three allocation rules, at the point money is spent. A dedicated
            rental takes chat over while it runs and its pack pays for it; that
            is enforced by dedicatedTarget and surprises people otherwise. */}
        <p className="muted" style={{ marginTop: 0 }}>
          Time credits buy model seconds on the shared model — no GPU choice is
          involved. A dedicated GPU is a separate rental that bills by the hour
          while it exists; while one is running it serves your chats and its own
          pack pays, leaving these credits untouched.
        </p>
        <PurchaseCard tiers={tiers} coins={coins} onBalanceUpdate={onBalanceUpdate} />
      </div>
    </div>
  );
}