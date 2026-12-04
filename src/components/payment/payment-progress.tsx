"use client";

import type { PaymentProgress } from "@/lib/payment-progress";

/**
 * The payment lifecycle stepper.
 *
 * Modelled on ChangeNow's exchange status: a short ordered list of milestones
 * where the finished ones are quiet, the current one carries the live detail,
 * and the ones ahead are visibly not yet true. The customer's question after
 * sending XMR is "did it arrive, and what am I waiting for", and a single word
 * cannot answer either half.
 *
 * The component renders only what the stage carries, so it cannot show a
 * confirmation count while waiting for a deposit or a "credited" row on a
 * payment that failed.
 */
export default function PaymentProgressPanel({ progress }: { progress: PaymentProgress }) {
  const failed = progress.stage === "underpaid" || progress.stage === "expired";

  return (
    <div
      className={`panel progress-panel${failed ? " failed" : ""}`}
      style={{ padding: 16, marginTop: 16 }}
      role="status"
      aria-live="polite"
    >
      <ol className="progress-steps">
        {progress.milestones.map((step, i) => (
          <li key={`${step.id}-${i}`} className={`progress-step ${step.state}`}>
            <span className="progress-marker" aria-hidden="true">
              {step.state === "done" ? (
                <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor">
                  <path d="M13.78 4.22a.75.75 0 0 1 0 1.06l-6.5 6.5a.75.75 0 0 1-1.06 0l-3-3a.75.75 0 1 1 1.06-1.06l2.47 2.47 5.97-5.97a.75.75 0 0 1 1.06 0Z" />
                </svg>
              ) : step.state === "failed" ? (
                <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor">
                  <path d="M4.22 4.22a.75.75 0 0 1 1.06 0L8 6.94l2.72-2.72a.75.75 0 1 1 1.06 1.06L9.06 8l2.72 2.72a.75.75 0 1 1-1.06 1.06L8 9.06l-2.72 2.72a.75.75 0 0 1-1.06-1.06L6.94 8 4.22 5.28a.75.75 0 0 1 0-1.06Z" />
                </svg>
              ) : step.state === "current" ? (
                <span className="progress-pulse" />
              ) : null}
            </span>
            <span className="progress-label">{step.label}</span>
          </li>
        ))}
      </ol>

      <div className="progress-headline">{progress.headline}</div>
      <div className="muted" style={{ marginTop: 4 }}>{progress.detail}</div>

      {progress.confirmations && (
        <div className="progress-bar" aria-hidden="true">
          <div
            className="progress-bar-fill"
            style={{
              width: `${Math.round((progress.confirmations.seen / progress.confirmations.required) * 100)}%`,
            }}
          />
        </div>
      )}

      {/* The count line is for a payment still confirming. On a settled receipt
          "10 of 10" only restates "credited", so it is omitted there and the
          transaction link carries the proof instead. */}
      {progress.confirmations && progress.stage === "confirming" && (
        <div className="muted" style={{ marginTop: 6, fontSize: 12 }}>
          {progress.confirmations.seen} of {progress.confirmations.required} blocks confirmed
          {progress.confirmationsFrom === "network" ? " (Monero network)" : ""}
        </div>
      )}

      {progress.transactionId && (
        <div style={{ marginTop: 8 }}>
          <a
            href={`https://www.exploremonero.com/transaction/${encodeURIComponent(progress.transactionId)}`}
            target="_blank"
            rel="noopener noreferrer"
            className="progress-link"
          >
            View transaction on the Monero explorer
          </a>
        </div>
      )}

      {typeof progress.funded === "number" && progress.funded > 0 && (
        <div className="progress-bar" aria-hidden="true">
          <div className="progress-bar-fill" style={{ width: `${Math.round(progress.funded * 100)}%` }} />
        </div>
      )}
    </div>
  );
}
