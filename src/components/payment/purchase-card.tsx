"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { iconFor } from "@/lib/coin-icons";
import { iconUrl } from "@/lib/icon-url";
import { coinLabel, type Tier } from "@/lib/payment-display";
import CurrencySelect, { CURRENCIES } from "@/components/payment/currency-select";
import PaymentDetails, { type ActivePurchase } from "@/components/payment/payment-details";
import SettleNotice, { type SettleOutcome } from "@/components/payment/settle-notice";
import PaymentProgressPanel from "@/components/payment/payment-progress";
import { derivePaymentProgress, type PaymentProgress } from "@/lib/payment-progress";

/**
 * The "Buy time credits" card: tier picker, display-currency selector, coin
 * picker, buy button, and the active-payment block with its own 5s polling
 * until the webhook settles the purchase. The card is the composition point —
 * the currency picker, payment details panel, and settle banner live in their
 * own focused components under src/components/payment.
 *
 * Rendered inside the portal page and the chat page's buy-credits modal.
 */
export default function PurchaseCard({
  tiers,
  coins,
  onBalanceUpdate,
  currencySlot,
}: {
  tiers: Tier[];
  coins: string[];
  /** Called with the fresh balance once a purchase settles (or polling ends). */
  onBalanceUpdate?: (seconds: number) => void;
  /** Host element for the currency select (e.g. the card heading's top-right). */
  currencySlot?: HTMLElement | null;
}) {
  const router = useRouter();
  const [selectedHours, setSelectedHours] = useState<number>(tiers[0]?.hours ?? 1);
  const [coin, setCoin] = useState<string>(coins[0] ?? "btc");
  const [active, setActive] = useState<ActivePurchase | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  /** Terminal settle outcome of the last active purchase: "underpaid" | "expired". */
  const [settle, setSettle] = useState<SettleOutcome | null>(null);
  /** Live position in the payment lifecycle, refreshed by the poll below. */
  const [progress, setProgress] = useState<PaymentProgress | null>(null);
  /** Display currency for prices; rate = how many CUR one USD buys. */
  const [currency, setCurrency] = useState<string>("USD");
  const [rate, setRate] = useState<number | null>(1);
  const ratesRef = useRef<Record<string, number | null>>({});

  const selectedTier = useMemo(() => tiers.find((t) => t.hours === selectedHours), [tiers, selectedHours]);

  /** The time-block buttons. */
  const tierButtons = tiers.map((t) => {
    const selected = selectedHours === t.hours;
    return (
      <button
        key={t.hours}
        type="button"
        aria-pressed={selected}
        onClick={() => setSelectedHours(t.hours)}
        className={`tier-btn${selected ? " selected" : ""}`}
      >
        <span>
          {t.hours}h {t.discount > 0 && <span className="muted">({Math.round((1 - t.discount) * 100)}% of base)</span>}
        </span>
        <span style={{ fontWeight: 600 }}>{fmtPrice(t.cents)}</span>
      </button>
    );
  });

  /** Price in the selected display currency; USD fallback while loading/unavailable. */
  function fmtPrice(cents: number): string {
    if (currency === "USD" || rate === null) return `$${(cents / 100).toFixed(2)}`;
    const symbol = CURRENCIES.find((c) => c.code === currency)?.symbol ?? "";
    return `${symbol}${(rate * (cents / 100)).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
  }

  // Load the USD -> currency rate (per-instance cache) whenever the selection changes.
  useEffect(() => {
    if (currency === "USD") {
      setRate(1);
      return;
    }
    const cached = ratesRef.current[currency];
    if (cached !== undefined) {
      setRate(cached);
      return;
    }
    let cancelled = false;
    setRate(null); // loading: show USD until the rate lands
    fetch(`/api/fx?amount=1&to=${encodeURIComponent(currency)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((b: { value?: number } | null) => {
        const v = b && Number.isFinite(Number(b.value)) && Number(b.value) > 0 ? Number(b.value) : null;
        ratesRef.current[currency] = v;
        if (!cancelled) setRate(v);
      })
      .catch(() => {
        ratesRef.current[currency] = null;
        if (!cancelled) setRate(null);
      });
    return () => {
      cancelled = true;
    };
  }, [currency]);

  // Poll the active purchase until confirmed (CryptAPI webhook credits seconds).
  useEffect(() => {
    if (!active) return;
    const t = setInterval(async () => {
      // A transient poll failure must not stop the loop: the webhook may still
      // land, and the next tick re-reads. Only a well-formed terminal status
      // ends it.
      const body = (await fetch(`/api/purchases/${active.purchaseId}`)
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null)) as
        | { status?: string; progress?: PaymentProgress }
        | null;
      if (!body || typeof body.status !== "string") return;

      // Render the stage on every tick, including while still pending: that is
      // the whole point. The loop stops only once the purchase is terminal.
      if (body.progress) setProgress(body.progress);
      if (body.status === "pending") return;

      clearInterval(t);
      if (body.status === "underpaid" || body.status === "expired") setSettle(body.status);
      // Nothing is cleared here: the stage stays on screen for every outcome, and
      // the address card is hidden by the stage itself (`showPaymentDetails`).
      // Clearing `active` used to take the confirmation away at the moment it
      // arrived, and it also erased the record of what the customer sent.
      const me = await fetch("/api/me")
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      if (me && Number.isFinite(Number(me.balanceSeconds))) onBalanceUpdate?.(Number(me.balanceSeconds));
      router.refresh();
    }, 5000);
    return () => clearInterval(t);
  }, [active, onBalanceUpdate, router]);

  async function buy() {
    setBusy(true);
    setError("");
    setSettle(null);
    // A new purchase starts its own lifecycle. Both are cleared because neither
    // is cleared on completion any more: the previous stage and the previous
    // payment's address card would otherwise sit next to the new one.
    setProgress(null);
    setActive(null);
    try {
      const res = await fetch("/api/purchases", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ hours: selectedHours, coin }),
      });
      // The route answers JSON on its own paths, but a proxy or the platform
      // can return HTML (502/504). `res.json()` would then throw and leave the
      // button stuck on "Creating…"; treat an unparseable body as no detail.
      const body = (await res.json().catch(() => ({}))) as {
        error?: string;
        purchaseId?: string;
        addressIn?: string;
        amountUsdCents?: number;
        seconds?: number;
        minimumTransactionCoin?: number;
        qrCode?: string | null;
        coinAmount?: number | null;
      };
      if (!res.ok) {
        setError(body.error ?? `purchase failed (${res.status}) — try again`);
        return;
      }
      if (!body.purchaseId || !body.addressIn) {
        setError("payment gateway returned an incomplete charge — try again");
        return;
      }
      // Show the first stage straight away rather than waiting 5 s for the
      // first poll: the customer has just been handed an address and needs to
      // know what to do with it.
      setProgress(
        derivePaymentProgress({
          purchaseStatus: "pending",
          amountXmr: body.coinAmount ?? null,
        }),
      );
      setActive({
        purchaseId: body.purchaseId,
        addressIn: body.addressIn,
        amountUsdCents: body.amountUsdCents ?? 0,
        seconds: body.seconds ?? 0,
        minimumTransactionCoin: body.minimumTransactionCoin,
        qrCode: body.qrCode,
        coinAmount: body.coinAmount,
      });
    } catch {
      setError("could not reach the payment service — try again");
    } finally {
      setBusy(false);
    }
  }

  const currencySelect = CURRENCIES.length > 0 &&
    (currencySlot ? (
      createPortal(<CurrencySelect currency={currency} onCurrencyChange={setCurrency} />, currencySlot)
    ) : (
      <div className="tier-field">
        <div className="muted field-label">Currency</div>
        <CurrencySelect currency={currency} onCurrencyChange={setCurrency} />
      </div>
    ));

  return (
    <div>
      <div className="tier-grid">{tierButtons}</div>
      {currencySelect}
      {coins.length > 0 && (
        <div className="tier-field">
          <div className="muted field-label">Pay with</div>
          <div className="coin-grid">
            {coins.map((c) => {
              const icon = iconFor(c);
              const selected = coin === c;
              return (
                <button
                  key={c}
                  type="button"
                  title={coinLabel(c)}
                  aria-pressed={selected}
                  onClick={() => setCoin(c)}
                  className={`coin-btn${selected ? " selected" : ""}`}
                >
                  {icon ? (
                    /* eslint-disable-next-line @next/next/no-img-element */
                    <img src={iconUrl(icon)} alt={coinLabel(c)} width={45} height={45} />
                  ) : (
                    <span style={{ fontSize: 24, fontWeight: 700 }}>{coinLabel(c).charAt(0)}</span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}
      {selectedTier && (
        <button type="button" className="btn btn-primary btn-block tier-buy" onClick={buy} disabled={busy || coins.length === 0}>
          {busy ? "Creating…" : `Buy ${selectedHours}h — ${fmtPrice(selectedTier.cents)} in ${coinLabel(coin)}`}
        </button>
      )}
      {error && <div className="error" style={{ marginTop: 12 }}>{error}</div>}

      {progress && <PaymentProgressPanel progress={progress} />}

      {active && progress?.showPaymentDetails !== false && (
        <PaymentDetails
          purchase={active}
          coin={coin}
          currency={currency}
          priceText={fmtPrice(active.amountUsdCents)}
        />
      )}

      {settle && <SettleNotice settle={settle} />}
    </div>
  );
}