# Purchase settlement: when each rail's money is final

> **Note (2026-12-03):** the settlement mechanism described here was
> consolidated into [`src/lib/settlement.ts`](../adr/0002-settlement-is-one-module.md).
> `confirmPurchase` no longer exists; the vendor facts and rail-finality
> reasoning below remain the reference for what each rail means by "settled".

Scope: the two crypto payment rails behind `POST /api/purchases`. BTCPay carries XMR; CryptAPI carries every other coin. Claims are primary-sourced from vendor documentation and vendor source at the commits below, or measured in this repo on 2026-12-01.

Sources pinned for this note:

- BTCPay Server `master` at `4698f552023b8a605562c1df036f3ed64933dee2`.
- BTCPay Monero plugin `master` at `6e95e5497d3167c603ca7864a717cf13f6e5c247`.
- BTCPay Greenfield v1 OpenAPI document, fetched from `https://docs.btcpayserver.org/API/Greenfield/v1/swagger.json`.
- CryptAPI docs pages fetched 2026-12-01.

## 1. BTCPay webhook event types

The webhook payload's `type` field lists the event names ([Greenfield OpenAPI](https://docs.btcpayserver.org/API/Greenfield/v1/swagger.json), schema `WebhookEvent`):

`InvoiceCreated`, `InvoiceReceivedPayment`, `InvoiceProcessing`, `InvoiceExpired`, `InvoiceSettled`, `InvoiceInvalid`, `InvoicePaymentSettled`, plus payout, payment-request, and subscriber events.

`WebhookEventType` also defines `InvoiceExpiredPaidPartial`, `InvoicePaidAfterExpiration`, and `InvoiceRefund` ([source](https://github.com/btcpayserver/btcpayserver/blob/master/BTCPayServer.Client/Models/WebhookEventType.cs)).

The mapping from invoice lifecycle to webhook event is one switch ([`InvoiceTriggerProvider.cs:150-186`](https://github.com/btcpayserver/btcpayserver/blob/master/BTCPayServer/Plugins/Webhooks/TriggerProviders/InvoiceTriggerProvider.cs)):

| Invoice event | Webhook event | Meaning |
|---|---|---|
| `Confirmed` or `MarkedCompleted` | `InvoiceSettled` | Payment met the store's confirmation policy, or the merchant marked it complete |
| `PaidInFull` | `InvoiceProcessing` | Accounted payments cover the price within tolerance, confirmations may still be pending |
| `PaymentSettled` | `InvoicePaymentSettled` | One payment method's payment reached `Settled` |
| `ReceivedPayment` | `InvoiceReceivedPayment` | A payment was seen, unconfirmed |
| `Expired` | `InvoiceExpired` | Invoice expired, `PartiallyPaid` flags partial payment |
| `FailedToConfirm` or `MarkedInvalid` | `InvoiceInvalid` | Payment did not confirm before the monitoring deadline |
| `ExpiredPaidPartial` | `InvoiceExpiredPaidPartial` | Expired with a partial payment |
| `PaidAfterExpiration` | `InvoicePaidAfterExpiration` | Paid after expiry |
| `Refund` | `InvoiceRefund` | Refund issued |

## 2. `InvoiceProcessing` is not final

The invoice state machine is in [`InvoiceWatcher.cs`](https://github.com/btcpayserver/btcpayserver/blob/master/BTCPayServer/HostedServices/InvoiceWatcher.cs):

- `:93-103`: from `New`, when `!invoice.IsUnderPaid`, emit `PaidInFull` and set status `Processing`. Accounted payments include `Processing` payments ([`InvoiceEntity.cs:1060`](https://github.com/btcpayserver/btcpayserver/blob/master/BTCPayServer/Services/Invoices/InvoiceEntity.cs)), so this can fire at zero confirmations.
- `:135-155`: from `Processing`, if `IsUnderPaid`, move back to `New` (`:151`). `InvoiceProcessing` does not survive an RBF cancellation or a dropped transaction.
- `:157-176`: from `Processing`, past the monitoring deadline with unconfirmed amount still due, emit `FailedToConfirm` and set `Invalid` (`:169`). Otherwise, when minimum net due is covered, set `Settled` (`:175`) and emit `Confirmed`.

So an invoice can go `Processing` to `Invalid`. Crediting on `InvoiceProcessing` hands out credit for a payment that may never confirm, and nothing in this app reverses a confirmed purchase. `confirmPurchase` only moves `pending` to `confirmed` or `underpaid` (`src/lib/purchases.ts:99-149`), and `expirePurchase` only moves `pending` (`src/lib/purchases.ts:71-77`).

**Current code is early.** `src/app/api/webhooks/btcpay/route.ts:39` accepts `InvoiceSettled` and `InvoiceProcessing`, which contradicts the file header at `:13` ("Only InvoiceSettled credits"). No test pins the `InvoiceProcessing` branch: `tests/btcpay-xmr.test.ts:53-74` sends `InvoiceSettled` only.

## 3. What the BTCPay webhook payload contains

`WebhookEvent` carries `deliveryId`, `webhookId`, `originalDeliveryId`, `isRedelivery`, `type`, `timestamp` ([source](https://github.com/btcpayserver/btcpayserver/blob/master/BTCPayServer.Client/Models/WebhookEvent.cs)). `WebhookInvoiceEvent` adds `storeId`, `invoiceId`, `metadata` ([source](https://github.com/btcpayserver/btcpayserver/blob/master/BTCPayServer.Client/Models/WebhookInvoiceEvent.cs)). The settled variant adds `manuallyMarked` and `overPaid`. The processing variant adds `overPaid`.

**The payload has no `amount` field.** `src/app/api/webhooks/btcpay/route.ts:49-56` reads `event.amount`, so `settledUsdCents` is always `undefined` and the underpayment guard never runs on this rail. Underpayment is instead enforced inside BTCPay, by `MinimumNetDue = Price * (1 - PaymentTolerance / 100) - PaidAmount.Net` ([`InvoiceEntity.cs:421`](https://github.com/btcpayserver/btcpayserver/blob/master/BTCPayServer/Services/Invoices/InvoiceEntity.cs)). The store default tolerance is `0` ([`StoreBlob.cs:27`](https://github.com/btcpayserver/btcpayserver/blob/master/BTCPayServer/Data/StoreBlob.cs)).

The invoice read endpoint answers `amount` (the invoice price) and `paidAmount` (what the customer paid, net of fees), plus `status`, `additionalStatus`, `currency`, `metadata` ([`InvoiceData` in the OpenAPI document](https://docs.btcpayserver.org/API/Greenfield/v1/swagger.json); builder at [`GreenfieldInvoiceController.cs:669-714`](https://github.com/btcpayserver/btcpayserver/blob/master/BTCPayServer/Controllers/GreenField/GreenfieldInvoiceController.cs)).

`src/lib/btcpay.ts:161` parses only `status` and `amount`. Reconciliation therefore compares the invoice price to the purchase price, a number that always matches. It is harmless while the gate is `Settled` (BTCPay already checked sufficiency) but it records a figure that is not what was paid. `paidAmount` is the field that means "what arrived".

## 4. XMR confirmation policy belongs to the plugin and store

The Monero plugin marks a payment `Settled` only when its confirmation count reaches the requirement ([`MoneroListener.cs:363`](https://github.com/btcpay-monero/btcpayserver-monero-plugin/blob/master/Plugins/Monero/Services/MoneroListener.cs)), computed at `:400-411`:

- If the transaction's unlock time exceeds its confirmations, the requirement is the difference.
- Otherwise a per-invoice `InvoiceSettledConfirmationThreshold` wins.
- Otherwise the store speed policy decides: `HighSpeed` 0, `MediumSpeed` 1, `LowMediumSpeed` 2, `LowSpeed` 6, default 6.

`InvoiceSettled` therefore means "the store's XMR policy is satisfied", not "six confirmations". With `HighSpeed` it can mean zero confirmations. That setting lives in the store, not the repo, so it is a deployment fact to confirm, not something this note can settle.

## 5. BTCPay delivery and idempotency

Delivery is HMAC-SHA256 over the raw body, header `BTCPay-Sig: sha256=<hex>`, keyed by the store webhook secret ([`WebhookSender.cs:161-163`](https://github.com/btcpayserver/btcpayserver/blob/master/BTCPayServer/Plugins/Webhooks/WebhookSender.cs)). The app verifies the same scheme (`src/lib/btcpay.ts:176-186`).

Automatic redelivery defaults to on ([`StoreWebhookData.cs:18`](https://github.com/btcpayserver/btcpayserver/blob/master/BTCPayServer.Client/Models/StoreWebhookData.cs)), retrying after 10 s, 1 min, then six times at 10 min, but only on 5xx, 429, 408, or a network error ([`WebhookSender.cs:119-137,193-203`](https://github.com/btcpayserver/btcpayserver/blob/master/BTCPayServer/Plugins/Webhooks/WebhookSender.cs)). A 200 ends it.

Duplicate deliveries are already absorbed by the `AND status = 'pending'` guard in `confirmPurchase`. `isRedelivery` and `deliveryId` are available and unused; they add a dedupe signal but are not required for correctness.

**Side effect to note.** `confirmPurchase` writes its `webhookUuid` argument into `gateway_ref` (`src/lib/purchases.ts:130`). The BTCPay route passes `btcpay:${event.invoiceId}`, overwriting the invoice id that reconciliation needs. Reconciliation only runs while a purchase is `pending`, so this cannot bite today. It would bite any future path that credits before settlement, which is the reason to remove `InvoiceProcessing` rather than keep it.

## 6. CryptAPI webhook semantics

Two webhook kinds ([Custom Payment Flow Webhooks](https://docs.cryptapi.io/webhooks/custom-payment-flow-webhooks)):

- `pending=1`: payment detected, not confirmed. No confirmed-only fields.
- `pending=0`: payment verified and forwarded. Adds `txid_out`, `confirmations`, `value_coin`, `value_coin_convert`, `value_forwarded_coin`, `value_forwarded_coin_convert`, `fee_coin`.

Amount fields:

| Field | Meaning | Source |
|---|---|---|
| `value_coin` | Amount the customer sent, before fees | same page |
| `value_forwarded_coin` | Amount forwarded to the merchant, after CryptAPI fees | same page |
| `value_coin_convert` | Fiat conversion of `value_coin`, present only with `convert=1` | same page |
| `value_forwarded_coin_convert` | Fiat conversion of `value_forwarded_coin`, present only with `convert=1` | same page |

The docs say to use `value_forwarded_coin` for the amount after fees. To decide whether the customer paid the invoice price, compare the gross field, because the customer pays the price plus the service fee. The app's preference for gross first, net second, is correct (`src/app/api/webhooks/gateway/[secret]/route.ts:98-103`, `src/lib/gateway.ts:196`).

`uuid` is the per-transaction identifier the docs say to store and check before processing to avoid duplicates. The app uses it as the ledger ref and the idempotency key, which matches the vendor's guidance.

`pending=0` is the credit trigger, and the app's `pending === "0"` check (`src/app/api/webhooks/gateway/[secret]/route.ts:91`) matches it.

## 7. CryptAPI logs and reconciliation

The logs endpoint reports each callback with `result`, `value_coin`, `value_forwarded_coin`, `confirmations`, and the last ten requests to your server including `request_url`, `responses`, `pending`, and `next_try` ([Check Payment Address Logs](https://docs.cryptapi.io/api/tickerlogs)).

`result` values ([same page](https://docs.cryptapi.io/api/tickerlogs)):

| Value | Meaning |
|---|---|
| `pending` | Transaction still confirming |
| `sent` | Payment forwarded to the merchant, but the webhook did not receive a valid `*ok*` |
| `done` | Payment forwarded and the webhook received a valid `*ok*` |

`sent` and `done` differ only in whether the webhook was acknowledged. The money has moved in both. `src/lib/reconcile.ts:83` accepting both is correct.

Retries use exponential backoff starting at 6 minutes, and a non-`*ok*` reply counts as failure ([CryptAPI llms.txt](https://docs.cryptapi.io/llms.txt), [webhook guide](https://docs.cryptapi.io/webhooks)). The app's `*ok*` reply is the contract.

## 8. Decisions this settles

| Rail | Condition that means final money | Current code | Verdict |
|---|---|---|---|
| BTCPay `xmr` | `InvoiceSettled` only | Accepts `InvoiceProcessing` too (`src/app/api/webhooks/btcpay/route.ts:39`) | **Too early.** Drop `InvoiceProcessing`; it can regress to `New` or `Invalid`. |
| BTCPay reconcile | Invoice status `Settled` | Waits for `Settled` (`src/lib/reconcile.ts:55`) | **Correct gate.** The amount it reads is the invoice price, not `paidAmount`. |
| BTCPay underpayment | BTCPay's own minimum net due, tolerance 0 | Reads `event.amount`, which never exists (`route.ts:49-56`) | **Dead guard.** Either trust the `Settled` gate or read `paidAmount` from the invoice. |
| CryptAPI | `pending=0` | Credits on `pending === "0"` (`gateway/[secret]/route.ts:91`) | **Correct.** |
| CryptAPI reconcile | Logs `result` of `sent` or `done` | Accepts both (`src/lib/reconcile.ts:83`) | **Correct.** |
| CryptAPI underpayment | Gross `value_coin_convert` against price | Gross first, net fallback (`gateway/[secret]/route.ts:98-103`) | **Correct comparison.** The 2% tolerance is the app's own policy. |

Expiry is asymmetric. Polling a pending BTCPay purchase does expire it when the invoice reports `Expired` or `Invalid` (`src/lib/reconcile.ts:61-63`), but the webhook route ignores both events, so a purchase only becomes `expired` on the next portal poll. CryptAPI has no webhook for a dead charge; the 72 h absent-deposit sweep at `src/lib/reconcile.ts:117-120` covers it. Neither rail credits on a dead state, so this is a status-display gap, not a money gap.

## 9. Open questions

- **BTCPay store settings are deployment state.** The store's speed policy and payment tolerance decide whether `Settled` means zero, one, or six XMR confirmations. Confirm them in the pay-server store before treating `Settled` as final. `scripts/btcpay-store.sh` prints both, and routes an onion `BTCPAY_URL` through Tor.
- **The BTCPay server is only reachable over Tor.** The Worker runtime cannot open a Tor circuit: `workerd` has no SOCKS client, and a `.onion` name has no public DNS record. Measured 2026-12-01: a live onion answered HTTP 200 through Tor's SOCKS port, the same name failed plain DNS, and a Node `fetch(url, { proxy })` option was ignored and went out on clearnet. So the deployed app must call a relay on the Tor side. `btcpayConfig()` refuses an onion base URL rather than failing at the first purchase.
- **Merchant-marked settlement.** `InvoiceSettled` also fires for `MarkedCompleted` with `manuallyMarked: true`. Crediting is intended there, but the payload does not distinguish it from an automatic settlement unless the field is read.
- **CryptAPI reorgs.** The docs say a confirmed webhook is "verified by blockchain" and carry `confirmations`, but do not state whether a confirmed payment can later be reorged. Treat credit as final.
- **Reconcile-time conversion.** When the logged `request_url` carries no convert data, `src/lib/reconcile.ts:108-110` converts the coin amount at the current rate, not the rate at payment time. The size of that gap is unmeasured.
- **Partial payment policy.** Both rails can report a partial payment. The app credits nothing and keeps the funds (`underpaid`). That is a product decision, not settled here.
