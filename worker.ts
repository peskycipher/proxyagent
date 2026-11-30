/**
 * Custom worker entry — extends the OpenNext-generated worker.
 *
 * `wrangler.jsonc` `main` points here. Inference runs on Modal, which scales
 * itself, so this worker has no background classes to export.
 */

// @ts-ignore — `.open-next/worker.js` is generated at build time by opennextjs-cloudflare
import { default as handler } from "./.open-next/worker.js";

export default {
  fetch: handler.fetch,
} satisfies ExportedHandler;
