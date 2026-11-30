"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { iconFor } from "@/lib/coin-icons";
import { iconUrl } from "@/lib/icon-url";
import { coinLabel, fmt, type Tier } from "@/lib/payment-display";
import CurrencySelect, { CURRENCIES } from "@/components/payment/currency-select";
import PaymentDetails, { type ActivePurchase } from "@/components/payment/payment-details";
import SettleNotice, { type SettleOutcome } from "@/components/payment/settle-notice";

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
  clusterId,
  modelId,
  offerAutoRent,
  currencySlot,
  tiersSlot,
  quoteUnavailable,
}: {
  tiers: Tier[];
  coins: string[];
  /** Called with the fresh balance once a purchase settles (or polling ends). */
  onBalanceUpdate?: (seconds: number) => void;
  /** Set for per-GPU packs: prices/credits bind to that cluster (billing decision). */
  clusterId?: string;
  /** The My GPU model selected for this cluster — recorded on the purchase so
   *  auto-rent serves it (cluster default when unset). */
  modelId?: string;
  /** Per-GPU packs only: offer "start the rental when payment confirms".
   *  Unoffered, the pack is banked and the Start button begins the rental. */
  offerAutoRent?: boolean;
  /** Host element for the currency select (e.g. the card heading's top-right). */
  currencySlot?: HTMLElement | null;
  /** Host element for the time-block buttons (e.g. the selected cluster row).
   *  Falls back to the card's own tier grid when unset. */
  tiersSlot?: HTMLElement | null;
  /** No qualifying live price for this cluster (slice 03): the checkout
   *  affordances are withheld entirely — the statement the portal/modal
   *  rendered is the whole interaction; nothing may charge a catalog
   *  estimate. Distinct from "$--" placeholders (a no-model selection) and
   *  from a load error. The currency select stays usable. */
  quoteUnavailable?: boolean;
}) {
  const router = useRouter();
  const [selectedHours, setSelectedHours] = useState<number>(tiers[0]?.hours ?? 1);
  const [coin, setCoin] = useState<string>(coins[0] ?? "btc");
  const [active, setActive] = useState<ActivePurchase | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  /** Off by default: a purchase banks hours; starting the box is its own act. */
  const [autoRent, setAutoRent] = useState(false);
  /** Terminal settle outcome of the last active purchase: "underpaid" | "expired". */
  const [settle, setSettle] = useState<SettleOutcome | null>(null);
  /** Display currency for prices; rate = how many CUR one USD buys. */
  const [currency, setCurrency] = useState<string>("USD");
  const [rate, setRate] = useState<number | null>(1);
  const ratesRef = useRef<Record<string, number | null>>({});

  const selectedTier = useMemo(() => tiers.find((t) => t.hours === selectedHours), [tiers, selectedHours]);

  /** The time-block buttons. Rendered into tiersSlot when the caller provides
   *  one (the selected cluster's table row), in the card's own grid otherwise. */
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
        <span style={{ fontWeight: 600 }}>{t.cents < 0 ? "$--" : fmtPrice(t.cents)}</span>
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
      const res = await fetch(`/api/purchases/${active.purchaseId}`);
      if (!res.ok) return;
      const body = (await res.json()) as { status: string };
      if (body.status !== "pending") {
        clearInterval(t);
        setActive(null);
        if (body.status === "underpaid" || body.status === "expired") setSettle(body.status);
        const me = await fetch("/api/me").then((r) => r.json());
        onBalanceUpdate?.(me.balanceSeconds ?? 0);
        router.refresh();
      }
    }, 5000);
    return () => clearInterval(t);
  }, [active, onBalanceUpdate, router]);

  async function buy() {
    setBusy(true);
    setError("");
    setSettle(null);
    const res = await fetch("/api/purchases", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        hours: selectedHours,
        coin,
        ...(clusterId ? { clusterId } : {}),
        ...(clusterId && modelId ? { modelId } : {}),
        ...(clusterId && offerAutoRent && autoRent ? { autorent: true } : {}),
      }),
    });
    const body = await res.json();
    setBusy(false);
    if (!res.ok) {
      setError(body.error ?? "purchase failed");
      return;
    }
    setActive({
      purchaseId: body.purchaseId,
      addressIn: body.addressIn,
      amountUsdCents: body.amountUsdCents,
      seconds: body.seconds,
      minimumTransactionCoin: body.minimumTransactionCoin,
      qrCode: body.qrCode,
      coinAmount: body.coinAmount,
    });
  }

  /** The display-currency picker — the only affordance that survives an
   *  unpriced quote (it prices nothing, so it harms nothing). */
  const currencySelect = CURRENCIES.length > 0 &&
    (currencySlot ? (
      createPortal(<CurrencySelect currency={currency} onCurrencyChange={setCurrency} />, currencySlot)
    ) : (
      <div className="tier-field">
        <div className="muted field-label">Currency</div>
        <CurrencySelect currency={currency} onCurrencyChange={setCurrency} />
      </div>
    ));

  // Unpriced quote: the statement is the whole interaction — tier buttons,
  // coin picker and Buy are withheld (absent, not grayed-out ghosts), because
  // any charge there would come from a forbidden catalog estimate. Rendered
  // into tiersSlot when the host provides one, inline otherwise.
  if (quoteUnavailable) {
    const note = (
      <div className="error" style={{ margin: "4px 8px" }}>
        Live price unavailable — per-GPU packs can't be bought right now. Nothing here charges or
        withholds existing paid time.
      </div>
    );
    return (
      <div>
        {currencySelect}
        {tiersSlot ? createPortal(note, tiersSlot) : note}
      </div>
    );
  }

  return (
    <div>
      {tiersSlot ? (
        createPortal(tierButtons, tiersSlot)
      ) : (
        <div className="tier-grid">{tierButtons}</div>
      )}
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
      {selectedTier && offerAutoRent && clusterId && (
        <label className="muted" style={{ display: "flex", gap: 8, alignItems: "flex-start", marginTop: 12 }}>
          <input
            type="checkbox"
            checked={autoRent}
            onChange={(e) => setAutoRent(e.target.checked)}
            disabled={busy}
          />
          <span>
            Start the GPU when the payment confirms. The instance bills by the hour
            while it exists, including when you are not chatting, until it is stopped.
          </span>
        </label>
      )}
      {selectedTier && (
        <button type="button" className="btn btn-primary btn-block tier-buy" onClick={buy} disabled={busy || coins.length === 0 || selectedTier.cents < 0}>
          {busy
            ? "Creating…"
            : selectedTier.cents < 0
              ? "Select a model and GPU cluster first"
              : `Buy ${selectedHours}h — $${(selectedTier.cents / 100).toFixed(2)} in ${coinLabel(coin)}`}
        </button>
      )}
      {error && <div className="error" style={{ marginTop: 12 }}>{error}</div>}

      {active && (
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