import type { MetadataRoute } from "next";

/**
 * Sitemap for the four public routes.
 *
 * The authenticated pages (/portal, /chat) are omitted on purpose: they answer
 * 302 to /login when unauthenticated, and a sitemap entry that redirects is a
 * crawl error.
 *
 * This is declared even though the live robots.txt is `Disallow: /` (a
 * deliberate Content-Signals policy). The file is then already correct if that
 * policy changes, and it costs one static route meanwhile.
 */
export default function sitemap(): MetadataRoute.Sitemap {
  const configured = (process.env.BASE_URL || "").replace(/\/$/, "");
  // Only an absolute http(s) origin is usable in a sitemap; anything else falls
  // back, so a malformed BASE_URL cannot emit relative or hostless URLs.
  const base = /^https?:\/\/[^\s]+$/.test(configured) ? configured : "https://proxyagent.rent";
  const lastModified = new Date();
  return ["", "/login", "/signup", "/privacy", "/terms"].map((path) => ({
    url: `${base}${path}`,
    lastModified,
    changeFrequency: path === "" ? "weekly" : "monthly",
    priority: path === "" ? 1 : 0.6,
  }));
}
