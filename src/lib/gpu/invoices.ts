/**
 * Vast platform-balance deposit reconciliation — READ-ONLY.
 *
 * The platform Vast account is funded by deliberately sized manual crypto
 * deposits in the vast console (owner decision in slice OPR.99.0.2.2: no
 * Stripe, no payment initiation, no account mutations). Reconciliation is the
 * read-only cross-check that a deposit actually landed: the vast billing
 * history endpoint lists payment rows per service, and the crypto processors
 * (bitpay / coinbase / crypto.com) identify which deposits settled, when, and
 * for how much.
 *
 * Data source (verified against docs.vast.ai/api-reference/billing/show-invoices):
 *   GET https://console.vast.ai/api/v1/invoices
 *   - `when` filter is REQUIRED (unix seconds: gte/gt/lte/lt); a missing or
 *     invalid range returns HTTP 200 with success:false.
 *   - `service` filter accepts eq/neq/in/notin over payment services;
 *     crypto top-ups come in as "bitpay", "coinbase" and "crypto.com".
 *   - Pagination via after_token → next_token (null when exhausted).
 *
 * Row shape from the docs example (amount is negative for a top-up row —
 * a charge against the invoice that credits the balance; sum defensively):
 *   { start, end, type: "credit", source, description,
 *     amount, metadata: { invoice_id, service }, items }
 *
 * Operational setup for the paired notification webhooks is documented in the
 * receiver header: src/app/api/webhooks/vast/route.ts (secret, subscription,
 * thresholds — all console/API setup done BY the operator, never from code).
 */

import { logger } from "@/lib/logger";
import { platformKey } from "./provision";

/** v1 billing endpoints live outside the v0 console base provision.ts uses. */
const INVOICES_API_BASE = "https://console.vast.ai/api/v1";
const INVOICES_PATH = "/invoices";

export interface VastInvoiceRow {
  /** Row start time, unix seconds (creation of the invoice entry). */
  when: number | null;
  /** Actual payment date, unix seconds (when the deposit settled). */
  paidOn: number | null;
  type: string | null;
  source: string | null;
  description: string | null;
  amountUsd: number | null;
  /** Payment service the row came in through, e.g. "bitpay", "crypto.com". */
  service: string | null;
  invoiceId: number | null;
}

export interface DepositReport {
  sinceSec: number;
  untilSec: number | null;
  /** Crypto-processor invoice rows in the window, newest first. */
  rows: VastInvoiceRow[];
  /** Sum of amountUsd over rows where it is a number. */
  totalUsd: number | null;
  /** Per-service subtotals: service → { count, totalUsd }. */
  byService: Record<string, { count: number; totalUsd: number }>;
}

const SERVICES = ["bitpay", "coinbase", "crypto.com"];
/** Pagination safety: vast pages at limit=60; a few pages cover any window. */
const MAX_PAGES = 20;

interface RawInvoiceRow {
  /** Row window per the docs example: {start, end}, unix seconds. */
  start?: number;
  end?: number;
  paid_on?: number;
  type?: string;
  source?: string;
  description?: string;
  amount?: number | string;
  metadata?: { invoice_id?: number; service?: string } | null;
}

function toRow(r: RawInvoiceRow): VastInvoiceRow {
  const amount = typeof r.amount === "string" ? Number(r.amount) : r.amount ?? null;
  return {
    when: typeof r.start === "number" ? r.start : null,
    paidOn: typeof r.paid_on === "number" ? r.paid_on : null,
    type: r.type ?? null,
    source: r.source ?? null,
    description: r.description ?? null,
    amountUsd: amount !== null && Number.isFinite(amount) ? amount : null,
    service: r.metadata?.service ?? null,
    invoiceId: r.metadata?.invoice_id ?? null,
  };
}

/** Crypto-processor invoice rows for the [sinceSec, untilSec) window. */
export async function listCryptoInvoiceRows(
  sinceSec: number,
  untilSec?: number,
): Promise<VastInvoiceRow[]> {
  // select_filters is a JSON-encoded query — per the docs examples.
  const filters: Record<string, unknown> = { when: { gte: sinceSec } };
  if (typeof untilSec === "number") (filters.when as Record<string, number>).lte = untilSec;
  filters.service = { in: SERVICES };

  const rows: VastInvoiceRow[] = [];
  let afterToken: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = new URL(`${INVOICES_API_BASE}${INVOICES_PATH}`);
    url.searchParams.set("select_filters", JSON.stringify(filters));
    if (afterToken) url.searchParams.set("after_token", afterToken);

    const res = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${platformKey()}` },
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text().catch(() => "");
    if (!res.ok) throw new Error(`vast invoices: ${res.status} ${text.slice(0, 300)}`);
    let body: {
      success?: boolean;
      next_token?: string | null;
      results?: RawInvoiceRow[];
    };
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error("vast invoices: non-JSON response");
    }
    if (body.success === false) throw new Error("vast invoices: rejected filters");

    for (const raw of body.results ?? []) rows.push(toRow(raw));
    afterToken = body.next_token ?? undefined;
    if (!afterToken) return rows;
  }
  throw new Error(`vast invoices: pagination exceeded ${MAX_PAGES} pages`);
}

/**
 * The window's crypto-deposit reconciliation report: the invoice rows vast
 * recorded for the manual deposits, totals, and a per-service breakdown.
 * Pure read — no alerts, no state, no mutations; ops compares against the
 * console deposits the operator knows the size of.
 */
export async function reconcileDeposits(
  sinceSec: number,
  untilSec?: number,
): Promise<DepositReport> {
  const rows = (await listCryptoInvoiceRows(sinceSec, untilSec))
    .sort((a, b) => (b.when ?? 0) - (a.when ?? 0));
  const byService: DepositReport["byService"] = {};
  let sum = 0;
  let summed = 0;
  for (const r of rows) {
    const svc = r.service ?? "unknown";
    byService[svc] ??= { count: 0, totalUsd: 0 };
    byService[svc].count++;
    if (r.amountUsd !== null) {
      sum += r.amountUsd;
      byService[svc].totalUsd += r.amountUsd;
      summed++;
    }
  }
  return {
    sinceSec,
    untilSec: untilSec ?? null,
    rows,
    totalUsd: summed > 0 ? sum : null,
    byService,
  };
}

/** Log the reconciliation run for the ops alert trail (audit, not paging). */
export function logDepositRecon(report: DepositReport): void {
  logger.info("vast deposit reconciliation", {
    services: report.byService,
    totalUsd: report.totalUsd,
    rowCount: report.rows.length,
  });
}