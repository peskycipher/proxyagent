"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { iconFor } from "@/lib/coin-icons";
import { iconUrl } from "@/lib/icon-url";

export interface Tier {
  hours: number;
  discount: number;
  cents: number;
}

interface ActivePurchase {
  purchaseId: string;
  addressIn: string;
  amountUsdCents: number;
  seconds: number;
  minimumTransactionCoin?: number;
  qrCode?: string | null;
  coinAmount?: number | null;
}

/** Display currencies for prices (CryptAPI-supported fiat, docs/convert.md).
 *  `flag` is the ISO 3166-1 alpha-2 country whose flag represents the currency
 *  (EUR → EU). */
const CURRENCIES = [
  { code: "USD", symbol: "$", flag: "us" },
  { code: "EUR", symbol: "€", flag: "eu" },
  { code: "GBP", symbol: "£", flag: "gb" },
  { code: "CAD", symbol: "C$", flag: "ca" },
  { code: "JPY", symbol: "¥", flag: "jp" },
  { code: "AUD", symbol: "A$", flag: "au" },
  { code: "CHF", symbol: "CHF ", flag: "ch" },
  { code: "CNY", symbol: "CN¥", flag: "cn" },
  { code: "INR", symbol: "₹", flag: "in" },
] as const;

/** Flag SVG for a currency (flagcdn, 40px wide — crisp at the 20px render size). */
function flagSrc(code: string): string {
  const flag = CURRENCIES.find((c) => c.code === code)?.flag ?? "xx";
  return `https://flagcdn.com/w40/${flag}.png`;
}

export function fmt(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const d = Math.floor(h / 24);
  if (d >= 365) {
    const rem = d % 365;
    return `${Math.floor(d / 365)}y ${Math.floor(rem / 30)}mo ${rem % 30}d ${h % 24}h ${m}m ${s}s`;
  }
  if (d >= 30) return `${Math.floor(d / 30)}mo ${d % 30}d ${h % 24}h ${m}m ${s}s`;
  if (h >= 24) return `${d}d ${h % 24}h ${m}m ${s}s`;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

/** Coin id -> display label: "trc20_usdt" -> "TRC20 USDT", "btc" -> "BTC". */
function coinLabel(coin: string): string {
  return coin.replace(/_/g, " ").toUpperCase();
}

/**
 * The "Buy time credits" card: tier picker, display-currency selector, coin
 * picker, buy button, and the active-payment block (QR + address + copies)
 * with its own 5s polling until the webhook settles the purchase.
 *
 * Rendered inside the portal page and the chat page's buy-credits modal.
 */
export default function PurchaseCard({
  tiers,
  coins,
  onBalanceUpdate,
  clusterId,
  /** When set, the currency select renders into this element instead of inline. */
  currencySlot,
  /** When set, the time blocks render into this element (the selected table row). */
  tiersSlot,
}: {
  tiers: Tier[];
  coins: string[];
  /** Called with the fresh balance once a purchase settles (or polling ends). */
  onBalanceUpdate?: (seconds: number) => void;
  /** Set for per-GPU packs: prices/credits bind to that cluster (billing decision). */
  clusterId?: string;
  /** Host element for the currency select (e.g. the card heading's top-right). */
  currencySlot?: HTMLElement | null;
  /** Host element for the time-block buttons (e.g. the selected cluster row).
   *  Falls back to the card's own tier grid when unset. */
  tiersSlot?: HTMLElement | null;
}) {
  const router = useRouter();
  const [selectedHours, setSelectedHours] = useState<number>(tiers[0]?.hours ?? 1);
  const [coin, setCoin] = useState<string>(coins[0] ?? "btc");
  const [active, setActive] = useState<ActivePurchase | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<"address" | "amount" | null>(null);
  /** Terminal settle outcome of the last active purchase: "underpaid" | "expired". */
  const [settle, setSettle] = useState<"underpaid" | "expired" | null>(null);
  /** Display currency for prices; rate = how many CUR one USD buys. */
  const [currency, setCurrency] = useState<string>("USD");
  const [currencyOpen, setCurrencyOpen] = useState(false);
  const [rate, setRate] = useState<number | null>(1);
  const ratesRef = useRef<Record<string, number | null>>({});

  /** The display-currency picker. A native <select> cannot render a flag
   *  inside an <option>, so this is a small listbox; same keyboard contract
   *  (Escape/arrows/Enter). Portaled into currencySlot when provided. */
  const currencySelect = (
    <div style={{ position: "relative", width: "auto" }}>
      <button
        type="button"
        id="currency-select"
        className="input"
        aria-label="Display currency for prices"
        aria-haspopup="listbox"
        aria-expanded={currencyOpen}
        onClick={() => setCurrencyOpen((o) => !o)}
        onKeyDown={(e) => {
          const i = CURRENCIES.findIndex((c) => c.code === currency);
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            const next = CURRENCIES[(i + (e.key === "ArrowDown" ? 1 : -1) + CURRENCIES.length) % CURRENCIES.length];
            setCurrency(next.code);
            setCurrencyOpen(true);
          } else if (e.key === "Escape" || e.key === "Enter") setCurrencyOpen(false);
        }}
        style={{ width: "auto", display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={flagSrc(currency)} alt="" width={20} height={15} style={{ borderRadius: 2 }} />
        {currency}
      </button>
      {currencyOpen && (
        <div
          role="listbox"
          aria-label="Display currency for prices"
          style={{
            position: "absolute", right: 0, top: "calc(100% + 4px)", zIndex: 20,
            background: "var(--panel, var(--bg))", border: "1px solid var(--border)",
            borderRadius: 8, padding: 4, minWidth: "100%",
          }}
        >
          {CURRENCIES.map((c) => (
            <button
              key={c.code}
              type="button"
              role="option"
              aria-selected={c.code === currency}
              onClick={() => {
                setCurrency(c.code);
                setCurrencyOpen(false);
              }}
              className={`tier-btn${c.code === currency ? " selected" : ""}`}
              style={{ width: "100%", display: "flex", alignItems: "center", gap: 8, border: "none", background: "transparent" }}
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={flagSrc(c.code)} alt="" width={20} height={15} style={{ borderRadius: 2 }} />
              {c.code}
            </button>
          ))}
        </div>
      )}
    </div>
  );

  const settleMessage: Record<"underpaid" | "expired", string> = {
    underpaid: "Payment received was below the purchase price, so no credits were added. A new payment address is needed to try again.",
    expired: "The payment window closed with no deposit detected. No charges were made — start a new purchase to try again.",
  };

  function copyToClipboard(value: string, which: "address" | "amount") {
    void navigator.clipboard.writeText(value).then(() => {
      setCopied(which);
      setTimeout(() => setCopied((c) => (c === which ? null : c)), 1500);
    });
  }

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
      body: JSON.stringify({ hours: selectedHours, coin, ...(clusterId ? { clusterId } : {}) }),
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

  return (
    <div>
      {tiersSlot ? (
        createPortal(tierButtons, tiersSlot)
      ) : (
        <div className="tier-grid">{tierButtons}</div>
      )}
      {CURRENCIES.length > 0 &&
        (currencySlot ? (
          createPortal(currencySelect, currencySlot)
        ) : (
          <div className="tier-field">
            <div className="muted field-label">Currency</div>
            {currencySelect}
          </div>
        ))}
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
                    value={fmtPrice(active.amountUsdCents)}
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
            Price: {fmtPrice(active.amountUsdCents)} for {fmt(active.seconds)}. Credits appear automatically
            after blockchain confirmation — this page updates on its own.
          </div>
        </div>
      )}

      {settle && (
        <div className="panel" style={{ padding: 16, marginTop: 16, border: "1px solid var(--danger)", display: "flex", alignItems: "flex-start", gap: 10, color: "var(--danger)" }}>
          {/* nerd-fonts symbol: cod-warning — SVG asset: public/icons/nf-cod-warning.svg */}
          <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" style={{ flexShrink: 0, marginTop: 3 }}>
            <path d="M14.831 11.965L9.206 1.714C8.965 1.274 8.503 1 8 1C7.497 1 7.035 1.274 6.794 1.714L1.169 11.965C1.059 12.167 1 12.395 1 12.625C1 13.383 1.617 14 2.375 14H13.625C14.383 14 15 13.383 15 12.625C15 12.395 14.941 12.167 14.831 11.965ZM13.625 13H2.375C2.168 13 2 12.832 2 12.625C2 12.561 2.016 12.5 2.046 12.445L7.671 2.195C7.736 2.075 7.863 2 8 2C8.137 2 8.264 2.075 8.329 2.195L13.954 12.445C13.984 12.501 14 12.561 14 12.625C14 12.832 13.832 13 13.625 13ZM8.75 11.25C8.75 11.664 8.414 12 8 12C7.586 12 7.25 11.664 7.25 11.25C7.25 10.836 7.586 10.5 8 10.5C8.414 10.5 8.75 10.836 8.75 11.25ZM7.5 9V5.5C7.5 5.086 7.836 4.75 8.25 4.75C8.664 4.75 9 5.086 9 5.5V9C9 9.414 8.664 9.75 8.25 9.75C7.836 9.75 7.5 9.414 7.5 9Z" />
          </svg>
          <span>
            <strong>{settle === "underpaid" ? "Payment underpaid" : "Payment expired"}</strong> — {settleMessage[settle]}
          </span>
        </div>
      )}
    </div>
  );
}