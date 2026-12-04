import { describe, expect, it } from "vitest";
import { coinLabel, fmt, purchaseDate } from "@/lib/payment-display";

describe("fmt duration boundaries", () => {
  it("formats seconds-only values", () => {
    expect(fmt(0)).toBe("0s");
    expect(fmt(45)).toBe("45s");
    expect(fmt(59)).toBe("59s");
  });

  it("formats minutes-only values", () => {
    expect(fmt(60)).toBe("1m 0s");
    expect(fmt(119)).toBe("1m 59s");
  });

  it("formats hours below a day", () => {
    expect(fmt(3600)).toBe("1h 0m 0s");
    expect(fmt(3661)).toBe("1h 1m 1s");
    expect(fmt(86399)).toBe("23h 59m 59s");
  });

  it("formats whole days and week-scale spans", () => {
    expect(fmt(86400)).toBe("1d 0h 0m 0s");
    expect(fmt(90061)).toBe("1d 1h 1m 1s");
  });

  it("switches to months at 30 days", () => {
    expect(fmt(30 * 86400)).toBe("1mo 0d 0h 0m 0s");
    expect(fmt(31 * 86400)).toBe("1mo 1d 0h 0m 0s");
  });

  it("switches to years at 365 days", () => {
    expect(fmt(365 * 86400)).toBe("1y 0mo 0d 0h 0m 0s");
    expect(fmt(366 * 86400)).toBe("1y 0mo 1d 0h 0m 0s");
  });
});

describe("coinLabel", () => {
  it("underscores become spaces and ids uppercase", () => {
    expect(coinLabel("trc20_usdt")).toBe("TRC20 USDT");
    expect(coinLabel("erc20_usdc")).toBe("ERC20 USDC");
  });

  it("already-uppercase ids pass through", () => {
    expect(coinLabel("btc")).toBe("BTC");
    expect(coinLabel("eth")).toBe("ETH");
  });
});
describe("purchaseDate", () => {
  it("renders one fixed text whatever the host locale or time zone", () => {
    // The server and the browser must produce identical characters or React
    // refuses to hydrate (#418). A bare toLocaleDateString() depends on both.
    const ms = Date.UTC(2026, 11, 4, 23, 30); // late in the UTC day on purpose
    const original = process.env.TZ;
    try {
      process.env.TZ = "Pacific/Kiritimati"; // UTC+14
      const east = purchaseDate(ms);
      process.env.TZ = "Pacific/Midway"; // UTC-11
      const west = purchaseDate(ms);
      expect(east).toBe(west);
      expect(east).toBe("Dec 4, 2026");
    } finally {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    }
  });
});
