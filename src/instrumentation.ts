import type { Instrumentation } from "next";
import { logger } from "@/lib/logger";

/**
 * Observability wiring, run once per server instance before it accepts
 * requests. See https://nextjs.org/docs/app/api-reference/file-conventions/instrumentation
 */
export async function register() {
  // Webhook alerting (no-op when ALERT_WEBHOOK_URL is unset). Installed before
  // the config check so a misconfiguration is actually delivered.
  const { installAlertSink } = await import("@/lib/alerts");
  installAlertSink();

  // Report a BTCPay rail that is configured but cannot work, once per boot.
  // `btcpayConfig()` is pure and silent because it runs on every page render;
  // this is the one place the reason is logged. Unset is not a problem.
  //
  // Import the config module directly, not `@/lib/btcpay`: that one carries the
  // HTTP client and `node:crypto`, and instrumentation runs in the Edge runtime.
  const { btcpayConfigProblem } = await import("@/lib/btcpay-config");
  const problem = btcpayConfigProblem();
  if (problem) {
    logger.error(problem.message, { hint: problem.hint });
  }
}

/** Uncaught server errors → console + alert webhook (when configured). */
export const onRequestError: Instrumentation.onRequestError = async (err, request, context) => {
  const message = err instanceof Error ? err.message : String(err);
  const digest = typeof err === "object" && err !== null && "digest" in err ? String(err.digest) : undefined;

  logger.error("unhandled server error", {
    message,
    digest,
    path: request.path,
    method: request.method,
    context,
  });

  // Await the delivery: Next.js requires async work here to be awaited.
  const { sendAlert } = await import("@/lib/alerts");
  const url = process.env.ALERT_WEBHOOK_URL;
  if (url) {
    await sendAlert(url, {
      ts: new Date().toISOString(),
      level: "error",
      message: `unhandled server error: ${message}`,
      fields: { digest, path: request.path, method: request.method },
    });
  }
};