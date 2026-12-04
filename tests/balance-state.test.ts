import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  LOW_BALANCE_SECONDS,
  balanceState,
  balanceTone,
  promptsPurchase,
} from "@/lib/balance-state";
import { presenceRedirect } from "@/app/chat/use-presence";
import PortalClient from "@/app/portal/portal-client";
import ProfilePanel from "@/components/chat/profile-panel";
import LowBalanceToast from "@/components/chat/low-balance-toast";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("next-auth/react", () => ({
  signOut: vi.fn(),
}));

describe("balanceState boundaries", () => {
  it("is unknown before the first server read", () => {
    expect(balanceState(null)).toBe("unknown");
    expect(balanceState(undefined)).toBe("unknown");
    expect(balanceState(Number.NaN)).toBe("unknown");
    expect(balanceState(Number.POSITIVE_INFINITY)).toBe("unknown");
  });

  it("is spent below one whole second, the ledger guard's predicate", () => {
    expect(balanceState(-5)).toBe("spent");
    expect(balanceState(0)).toBe("spent");
    expect(balanceState(0.5)).toBe("spent");
  });

  it("is low from one second up to just under the low threshold", () => {
    expect(balanceState(1)).toBe("low");
    expect(balanceState(LOW_BALANCE_SECONDS - 1)).toBe("low");
    expect(balanceState(899)).toBe("low");
  });

  it("is ok at the threshold and above", () => {
    expect(balanceState(LOW_BALANCE_SECONDS)).toBe("ok");
    expect(balanceState(900)).toBe("ok");
    expect(balanceState(86_400)).toBe("ok");
  });
});

describe("render helpers", () => {
  it("tones only the warning states", () => {
    expect(balanceTone(0)).toBe("spent");
    expect(balanceTone(899)).toBe("low");
    expect(balanceTone(900)).toBe("");
    expect(balanceTone(null)).toBe("");
  });

  it("prompts a purchase only when time is low or spent", () => {
    expect(promptsPurchase("spent")).toBe(true);
    expect(promptsPurchase("low")).toBe(true);
    expect(promptsPurchase("ok")).toBe(false);
    expect(promptsPurchase("unknown")).toBe(false);
  });
});

describe("presence redirect", () => {
  it("sends an expired session to login", () => {
    expect(presenceRedirect(401, 3600)).toBe("/login");
  });

  it("sends a spent account to the portal from the balance it reads", () => {
    // The heartbeat does not bill, so it never answers 402; the spent state
    // comes from the balance in the body.
    expect(presenceRedirect(200, 0)).toBe("/portal");
  });

  it("reads the same spent boundary as the ledger, not a literal zero", () => {
    expect(presenceRedirect(200, 0)).toBe("/portal");
    expect(presenceRedirect(200, 0.5)).toBe("/portal");
    expect(presenceRedirect(200, 1)).toBeNull();
    expect(presenceRedirect(200, 899)).toBeNull();
  });

  it("stays put when the body carries no balance", () => {
    expect(presenceRedirect(200, undefined)).toBeNull();
  });
});

function portalHtml(balanceSeconds: number): string {
  return renderToStaticMarkup(
    createElement(PortalClient, {
      email: "a@example.com",
      balanceSeconds,
      tiers: [],
      coins: [],
      purchases: [],
    }),
  );
}

describe("portal derives from the shared reading", () => {
  it("disables Chat when the account is spent", () => {
    for (const seconds of [0, 0.5]) {
      const html = portalHtml(seconds);
      expect(html).toContain('disabled="" title="No credits — buy time below"');
      expect(html).not.toContain('href="/chat"');
    }
  });

  it("offers Chat from the first billable second", () => {
    // 1 is the boundary the old `balance > 1` check got wrong: the chat
    // heartbeat bills a single second, so the portal must allow it.
    for (const seconds of [1, 899, 900]) {
      const html = portalHtml(seconds);
      expect(html).toContain('class="btn btn-chat" href="/chat"');
      expect(html).not.toContain("disabled");
    }
  });

  it("turns the available total red only when spent", () => {
    expect(portalHtml(0)).toContain("var(--danger)");
    expect(portalHtml(1)).toContain("var(--text)");
  });
});

function profileHtml(balance: number | null): string {
  return renderToStaticMarkup(
    createElement(ProfilePanel, {
      userEmail: "a@example.com",
      avatar: null,
      avatarSrc: null,
      balance,
      menuOpen: false,
      setMenuOpen: () => {},
      theme: "dark",
      applyTheme: () => {},
      onOpenSettings: () => {},
      onOpenBuy: () => {},
      fileInputRef: { current: null },
      onUploadFile: () => {},
      onRemoveAvatar: () => {},
    }),
  );
}

describe("sidebar chip derives from the shared reading", () => {
  it("shows a placeholder before the first read", () => {
    expect(profileHtml(null)).toContain("balance…");
  });

  it("marks low and spent, and leaves ok untoned", () => {
    expect(profileHtml(899)).toContain('class="countdown-time low"');
    expect(profileHtml(0)).toContain('class="countdown-time spent"');
    expect(profileHtml(900)).toContain('class="countdown-time"');
  });

  it("prints the server-fed value itself", () => {
    expect(profileHtml(899)).toContain("14m 59s");
    expect(profileHtml(900)).toContain("15m 0s");
  });
});

describe("banner prints the server-fed value", () => {
  it("renders the seconds prop verbatim", () => {
    const at = (seconds: number) =>
      renderToStaticMarkup(
        createElement(LowBalanceToast, { balance: seconds, onBuy: () => {}, onDismiss: () => {} }),
      );
    expect(at(899)).toContain("14m 59s");
    expect(at(1)).toContain("1s");
  });
});
