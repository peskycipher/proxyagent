"use client";

import { useState } from "react";

/** Display currencies for prices (CryptAPI-supported fiat, docs/convert.md).
 *  `flag` is the ISO 3166-1 alpha-2 country whose flag represents the currency
 *  (EUR → EU). */
export const CURRENCIES = [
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

/** The "Buy time credits" display-currency picker. A native <select> cannot
 *  render a flag inside an <option>, so this is a small listbox; same keyboard
 *  contract (Escape/arrows/Enter). Controlled: holds only its open state. */
export default function CurrencySelect({
  currency,
  onCurrencyChange,
}: {
  /** The selected display currency. */
  currency: string;
  /** Fired when the selection changes (arrow keys or option click). */
  onCurrencyChange: (code: string) => void;
}) {
  const [open, setOpen] = useState(false);

  return (
    <div style={{ position: "relative", width: "auto" }}>
      <button
        type="button"
        id="currency-select"
        className="input"
        aria-label="Display currency for prices"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          const i = CURRENCIES.findIndex((c) => c.code === currency);
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            const next = CURRENCIES[(i + (e.key === "ArrowDown" ? 1 : -1) + CURRENCIES.length) % CURRENCIES.length];
            onCurrencyChange(next.code);
            setOpen(true);
          } else if (e.key === "Escape" || e.key === "Enter") setOpen(false);
        }}
        style={{ width: "auto", display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={flagSrc(currency)} alt="" width={20} height={15} style={{ borderRadius: 2 }} />
        {currency}
      </button>
      {open && (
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
                onCurrencyChange(c.code);
                setOpen(false);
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
}