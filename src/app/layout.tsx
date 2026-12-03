import type { Metadata, Viewport } from "next";
import Script from "next/script";
import "./globals.css";

/**
 * metadataBase makes relative URLs in metadata absolute, which OpenGraph and
 * canonical links require; without it Next emits relative og:url values that
 * crawlers ignore. BASE_URL is the deployed origin (the same variable the
 * purchase flow already requires), so shares point at the live host.
 */
const siteUrl = process.env.BASE_URL || "https://proxyagent.rent";

/**
 * new URL() throws on a malformed value, and this module is imported by every
 * render, so a bad BASE_URL would take the whole site down rather than one
 * page. Fall back to the canonical origin when the env var is not a usable
 * absolute URL.
 */
function metadataBase(): URL {
  try {
    return new URL(siteUrl);
  } catch {
    return new URL("https://proxyagent.rent");
  }
}

export const metadata: Metadata = {
  metadataBase: metadataBase(),
  // The product name is "Proxy Agent"; the old lowercase title showed the repo
  // name in the tab and in every share card.
  title: "Proxy Agent — metered AI chat credits",
  description: "Uncensored AI chat, metered to the second, prepaid in crypto.",
  alternates: { canonical: "/" },
  openGraph: {
    type: "website",
    url: "/",
    siteName: "Proxy Agent",
    title: "Proxy Agent — metered AI chat credits",
    description: "Uncensored AI chat, metered to the second, prepaid in crypto.",
  },
  twitter: {
    card: "summary",
    title: "Proxy Agent — metered AI chat credits",
    description: "Uncensored AI chat, metered to the second, prepaid in crypto.",
  },
  // The public pages are deliberately not indexable (live robots.txt is
  // Disallow: /). This only stops a share preview from being suppressed.
  robots: { index: false, follow: false },
};

/** Mobile browsers otherwise fall back to a ~980px virtual desktop viewport. */
export const viewport: Viewport = { width: "device-width", initialScale: 1 };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    /* suppressHydrationWarning: the theme-init script (below) intentionally
       mutates <html data-theme> from localStorage before React hydrates, so
       the server HTML can't match that attribute. Scoped to this element's
       own attributes only — child mismatches are still reported. */
    <html lang="en" suppressHydrationWarning>
      <body>
        {/* Apply the persisted theme before first paint to avoid a flash.
            Fully static inline script (no user input). */}
        <Script id="theme-init" strategy="beforeInteractive">
          {`try{var t=localStorage.getItem("theme");if(t==="light"||t==="dark")document.documentElement.dataset.theme=t}catch(e){}`}
        </Script>
        {children}
      </body>
    </html>
  );
}
