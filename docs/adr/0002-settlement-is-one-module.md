# Settlement is one module, called by every path that credits a purchase

A confirmed payment credits exactly once and produces exactly one receipt
(email + telemetry). Both payment rails and reconciliation call
`src/lib/settlement.ts`'s `settle`; routes authenticate and parse, then stop.
`confirmPurchase` is gone, and no route writes a purchase status, a ledger
row, a receipt, or a telemetry event itself.

The three entry points that previously settled money disagreed: the CryptAPI
webhook emailed and tracked, the BTCPay webhook tracked under different field
names and emailed nothing, and reconciliation credited silently. The glossary
already claimed they were one step, so the code was the thing that was wrong.

## Consequences

- `purchases.gateway_ref` keeps the rail's charge id for the life of the
  purchase, so reconciliation can poll a settled invoice. The rail's
  settlement reference goes in the new `settlement_ref` column.
- Effects run after the settlement batch commits, at most once and
  best-effort. A crash between commit and effect loses that one email; the
  redelivery is already-final and does not resend. An outbox for
  exactly-once delivery is deliberately not built.
- `purchase.credited` carries one field vocabulary:
  `app.purchase.seconds` and `app.purchase.usd_cents` (previously the BTCPay
  path emitted `app.purchase.secs` and omitted the amount).
