import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { viewport } from "@/app/layout";
import ChatClient from "@/app/chat/chat-client";
import PaymentDetails from "@/components/payment/payment-details";

// ChatClient calls useRouter at render; a stub keeps the render server-side.
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

describe("mobile viewport", () => {
  it("layout viewport is device-width at initial scale 1", () => {
    // The module's exported value is what Next renders into the meta tag.
    expect(viewport).toEqual({ width: "device-width", initialScale: 1 });
  });
});

describe("chat shell markup", () => {
  const html = renderToStaticMarkup(
    createElement(ChatClient, { userEmail: "a@example.com", tiers: [], coins: [] }),
  );

  it("renders the sidebar, backdrop, and shell the mobile CSS targets", () => {
    expect(html).toContain('class="chat-shell"');
    expect(html).toContain('class="chat-sidebar"');
    expect(html).toContain('class="chat-backdrop"');
  });
});

describe("payment panel markup", () => {
  const html = renderToStaticMarkup(
    createElement(PaymentDetails, {
      purchase: {
        purchaseId: "pur_1",
        addressIn: "bc1qexample",
        amountUsdCents: 636,
        seconds: 3600,
        coinAmount: 0.0001,
      },
      coin: "btc",
      currency: "USD",
      priceText: "$6.36",
    }),
  );

  it("renders the flex row and amount grid the responsive CSS targets", () => {
    expect(html).toContain("pay-flex");
    expect(html).toContain("amount-row");
  });

  it("renders the deposit address and the locked equivalent", () => {
    expect(html).toContain("bc1qexample");
    expect(html).toContain("$6.36");
  });
});
