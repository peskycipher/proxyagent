"use client";

import { useState } from "react";
import { fmt } from "@/lib/payment-display";

/** An in-flight purchase as returned by POST /api/purchases. */
export interface ActivePurchase {
  purchaseId: string;
  addressIn: string;
  amountUsdCents: number;
  seconds: number;
  minimumTransactionCoin?: number;
  qrCode?: string | null;
  coinAmount?: number | null;
}

/** The active-payment panel: QR + deposit address + copies, the coin amount
 *  and its locked fiat equivalent, the minimum-transaction warning, and the
 *  "Price: … for …" pending line shown until the webhook settles. */
export default function PaymentDetails({
  purchase: active,
  coin,
  currency,
  /** The purchase price formatted in the selected display currency. */
  priceText,
}: {
  purchase: ActivePurchase;
  /** The coin being paid with, for the uppercase amount labels. */
  coin: string;
  /** Selected display currency, labeled on the equivalent field. */
  currency: string;
  priceText: string;
}) {
  const [copied, setCopied] = useState<"address" | "amount" | null>(null);

  function copyToClipboard(value: string, which: "address" | "amount") {
    void navigator.clipboard.writeText(value).then(() => {
      setCopied(which);
      setTimeout(() => setCopied((c) => (c === which ? null : c)), 1500);
    });
  }

  return (
    <div className="panel" style={{ padding: 16, marginTop: 16 }}>
      <div style={{ fontWeight: 600, marginBottom: 8 }}>Send payment to:</div>
      <div className="pay-flex">
        {active.qrCode && (
          /* eslint-disable-next-line @next/next/no-img-element */
          <img
            src={`data:image/png;base64,${active.qrCode}`}
            alt="Payment QR code"
            width={240}
            height={240}
            className="qr-img"
            style={{ borderRadius: 8, border: "1px solid var(--border)" }}
          />
        )}
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <div style={{ wordBreak: "break-all", fontFamily: "monospace", background: "var(--bg)", padding: 10, borderRadius: 8, flex: 1 }}>
              {active.addressIn}
            </div>
            <button
              type="button"
              className="btn"
              style={{
                padding: "2px 10px",
                fontSize: 13,
                flexShrink: 0,
                background: copied === "address" ? "var(--border)" : undefined,
                color: copied === "address" ? "var(--accent)" : undefined,
              }}
              onClick={() => copyToClipboard(active.addressIn, "address")}
            >
              {copied === "address" ? "Copied!" : "Copy"}
            </button>
          </div>
          {typeof active.coinAmount === "number" && (
            <div className="amount-row" style={{ marginTop: 10 }}>
              <span className="muted">Amount to transfer:</span>
              <div className="amount-value">
                <code style={{ background: "var(--bg)", padding: "6px 10px", borderRadius: 8 }}>
                  ≈ {active.coinAmount.toLocaleString("en-US", { maximumFractionDigits: 8 })} {coin.toUpperCase()}
                </code>
                <button
                  type="button"
                  className="btn"
                  style={{
                    padding: "2px 10px",
                    fontSize: 13,
                    background: copied === "amount" ? "var(--border)" : undefined,
                    color: copied === "amount" ? "var(--accent)" : undefined,
                  }}
                  onClick={() => copyToClipboard(String(active.coinAmount), "amount")}
                >
                  {copied === "amount" ? "Copied!" : "Copy"}
                </button>
              </div>
            </div>
          )}
          {/* Locked equivalent: the transaction's amount in the selected
              display currency. Read-only by design — the coin amount is
              what the customer transfers; this is its fiat value. Shares
              the 180px label column with the row above, so both amount
              fields start at the same left edge. */}
          <div className="amount-row" style={{ marginTop: 8 }}>
            <span className="muted">Equivalent ({currency}):</span>
            <div className="amount-value">
              <input
                className="input"
                type="text"
                readOnly
                aria-readonly="true"
                aria-label={`Transaction equivalent in ${currency}`}
                value={priceText}
                style={{ width: 150, background: "var(--bg)", color: "var(--muted)", cursor: "default" }}
              />
              {/* nerd-fonts symbol: cod-lock — SVG asset: public/icons/nf-cod-lock.svg */}
              <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" style={{ flexShrink: 0, color: "var(--muted)" }}>
                <path d="M8 9C8.55228 9 9 9.44771 9 10C9 10.5523 8.55228 11 8 11C7.44772 11 7 10.5523 7 10C7 9.44771 7.44772 9 8 9Z" />
                <path d="M11.5 6H12C12.5523 6 13 6.44771 13 7V12C13 12.5523 13 12.5523 12 13H4C3.44771 13 3 12.5523 3 12V7C3 6.44771 3.44772 6 4 6H4.5V5C4.5 3.61929 5.61929 2.5 7 2.5H8C9.38071 2.5 10.5 3.61929 10.5 5V6H11.5Z" fillRule="evenodd" clipRule="evenodd" opacity="0" />
                <path d="M5 6V4.5C5 3.11929 6.11929 2 7.5 2H8.5C9.88071 2 11 3.11929 11 4.5V6H12C12.5523 6 13 6.44772 13 7V12C13 12.5523 13 12.5523 12 13H4C3.44772 13 3 12.5523 3 12V7H4ZM7.5 3C6.67157 3 6 3.67157 6 4.5V6H10V4.5C10 3.67157 9.32843 3 8.5 3H7.5ZM4 7V12H12V7H4ZM8 9C8.55228 9 9 9.44771 9 10C9 10.5523 8.55228 11 8 11C7.44772 11 7 10.5523 7 10C7 9.44771 7.44772 9 8 9Z" />
              </svg>
            </div>
          </div>
          {typeof active.minimumTransactionCoin === "number" && (
            <div style={{ marginTop: 10, padding: "8px 10px", borderRadius: 8, background: "var(--bg)", border: "1px solid var(--border)", display: "flex", alignItems: "center", gap: 8 }}>
              {/* nerd-fonts symbol: cod-warning — SVG asset: public/icons/nf-cod-warning.svg */}
              <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" style={{ flexShrink: 0 }}>
                <path d="M14.831 11.965L9.206 1.714C8.965 1.274 8.503 1 8 1C7.497 1 7.035 1.274 6.794 1.714L1.169 11.965C1.059 12.167 1 12.395 1 12.625C1 13.383 1.617 14 2.375 14H13.625C14.383 14 15 13.383 15 12.625C15 12.395 14.941 12.167 14.831 11.965ZM13.625 13H2.375C2.168 13 2 12.832 2 12.625C2 12.561 2.016 12.5 2.046 12.445L7.671 2.195C7.736 2.075 7.863 2 8 2C8.137 2 8.264 2.075 8.329 2.195L13.954 12.445C13.984 12.501 14 12.561 14 12.625C14 12.832 13.832 13 13.625 13ZM8.75 11.25C8.75 11.664 8.414 12 8 12C7.586 12 7.25 11.664 7.25 11.25C7.25 10.836 7.586 10.5 8 10.5C8.414 10.5 8.75 10.836 8.75 11.25ZM7.5 9V5.5C7.5 5.086 7.836 4.75 8.25 4.75C8.664 4.75 9 5.086 9 5.5V9C9 9.414 8.664 9.75 8.25 9.75C7.836 9.75 7.5 9.414 7.5 9Z" />
              </svg>
              <span>
                Minimum transaction: <strong>{active.minimumTransactionCoin} {coin.toUpperCase()}</strong> — payments below
                this amount are <strong>not credited and the funds are lost</strong>.
              </span>
            </div>
          )}
        </div>
      </div>
      <div className="muted" style={{ marginTop: 8 }}>
        Price: {priceText} for {fmt(active.seconds)}. Credits appear automatically
        after blockchain confirmation — this page updates on its own.
      </div>
    </div>
  );
}