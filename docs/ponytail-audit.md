# Audit: proxy-agent (whole repo)

**What this repo does:** A metered, uncensored LLM chat service: Next.js on Cloudflare Workers, SQLite/D1, prepaid time credits paid in crypto via CryptAPI. Users buy time in blocks, chat debits real usage, and a new feature rents each user their own vast.ai GPU instance, billed per second of uptime from per-GPU credit packs. **Load assumed:** a small paid service — tens of users, a handful of concurrent dedicated rentals. Money correctness matters more than raw scale, but the vast.ai console API limits matter at even two or three concurrent users.

## Must fix

1. **Uptime billing mixes milliseconds with seconds — users get re-billed for the same time over and over** (`src/lib/gpu/lifecycle.ts:126`)
   - **What this is:** Every 30 seconds the rental reconciler debits elapsed seconds from the GPU pack, then advances the billing clock `billed_upto`.
   - **Problem:** `billed_upto` is epoch milliseconds, `billed` is seconds, and the code does `billed_upto: upto + billed`. The clock advances by `billed` milliseconds instead of `billed` seconds, so the next tick re-bills almost the same window. Each 30s tick bills ~30, ~59, ~89 seconds…: after 10 minutes of rental the user has been billed ~105 minutes.
   - **Fix:** `putPodRow(userId, { billed_upto: upto + billed * 1000 })`.
   - **If we skip it:** Every dedicated rental massively over-charges. This is the billing core of the new feature.

2. **The portal GPU table can never load — the fetch was never written** (`src/app/portal/portal-client.tsx:131-136`)
   - **What this is:** Picking a model in the portal should fetch `GET /api/gpu/clusters` and render the cluster table.
   - **Problem:** The select's `onChange` only sets the model id. There is no `fetch` call in the file (`grep -c "fetch("` returns 0). `clusters` stays null forever; the table renders a header with zero rows. The spinner CSS and the `clustersError` state are dead.
   - **Fix:** Add the on-change fetch plus loading spinner and error line, rendering into the existing state.
   - **If we skip it:** The portal cannot sell per-GPU packs at all — the core purchase flow is unreachable.

3. **The portal shows one price and charges another** (`src/lib/purchases.ts:37` vs `src/app/api/gpu/clusters/route.ts:33-38`)
   - **What this is:** The portal table prices time blocks from the live vast.ai offer market; the purchase charges the static catalog estimate.
   - **Problem:** `/api/gpu/clusters` computes block prices from the cheapest live offer (`dph_total` × 1.2), but `createPurchase` prices with `packUsdCents`, the catalog estimate × 1.2. Today 4× RTX 4090 is ~$2.18/h live vs $1.92/h catalog: the user sees $26.16 for 12h and is charged $23.04.
   - **Fix:** Extract one `liveRateCents(clusterId)` helper used by both routes, so display and charge use the same computation at (nearly) the same moment.
   - **If we skip it:** Advertised prices are wrong in whichever direction the market moves; undercharging is direct revenue loss.

4. **`debitGpu` is a read-then-write; concurrent reconciles double-bill or crash** (`src/lib/gpu/store.ts:73-90`)
   - **What this is:** Uptime debits clamp to the user's remaining pack balance before writing.
   - **Problem:** The balance is read, clamped in JS, then written in a separate statement. A Durable Object's alarm and a status fetch can both run `reconcileGpuPod` at once: both read the same balance and the same `billed_upto`, both debit the same seconds — and when the writes collide the `CHECK (balance_seconds >= 0)` makes the batch throw. The classic `debit()` in `src/lib/credits.ts:33-49` already solves this with a `WHERE balance_seconds >= ?` guard.
   - **Fix:** Copy the credits.ts pattern into `debitGpu`: one atomic guarded UPDATE, use the returned change count to decide what was billed.
   - **If we skip it:** Double-billing and failed ticks that re-bill the same window on retry.

## Should fix

5. **Admin-added models rent the wrong model** (`src/lib/gpu/onstartup-script.ts`, `src/lib/gpu/lifecycle.ts:169`)
   - **What this is:** The admin can add any Hugging Face repo to the portal's model select.
   - **Problem:** Provisioning always deploys the built-in onstart script — the fixed Qwen3.8 IQ3_S repo and alias — regardless of which model the user bought, and `dedicatedTarget` returns `MODELS[0].name` as the served alias. A user who buys a different model is served Qwen3.8.
   - **Fix:** Feed the model's `hfRepo` and `name` into the onstart script's download and `--alias` (the captured config exists for exactly this), or only offer models the provisioner can deploy.
   - **If we skip it:** Customers pay for model X and get model Y.

6. **Dedicated users are locked out of the llama-ui proxy** (`src/app/llama-ui/[...llamaPath]/route.ts:144`)
   - **What this is:** The `/llama-ui` completion proxy shares the billing gate with chat.
   - **Problem:** It calls `billedStreamGate("llamaproxy", userId)` without the dedicated balance, and streams without the dedicated target. A user whose credits are all in a GPU pack gets a 402 "insufficient credits" even with their own instance running.
   - **Fix:** Mirror the chat route: resolve `dedicatedTarget`, pass its balance to the gate, set `noDebit`, and stream to the user's endpoint.
   - **If we skip it:** A paid feature appears broken to exactly the users who paid for it.

7. **The admin form multiplies every number by 1024** (`src/app/admin/admin-client.tsx:167`)
   - **What this is:** The Context/Reasoning/Response fields are converted from displayed "256K" to raw tokens before saving.
   - **Problem:** `numK` strips the K and multiplies by 1024 unconditionally. The fields are editable; if the user types a raw count like `262144`, it is stored as 268 million tokens, and the KV sizing then rejects every GPU.
   - **Fix:** Multiply only when the K suffix was present.
   - **If we skip it:** One hand-edited field silently breaks that model's portal search.

8. **Cheapest-offer ranking is dead code** (`src/lib/gpu/catalog.ts:118-127`)
   - **What this is:** `pickBestOffer` is meant to rent the best offer: reliability first, then price.
   - **Problem:** It ranks on `priceDolhr`, a field vast no longer returns; live offers carry `dph_total`, mapped to `dphTotal`, which the ranker ignores. Every offer ties on `Infinity`, so selection falls through to the lowest id.
   - **Fix:** Rank on `dphTotal ?? priceDolhr ?? Infinity`.
   - **If we skip it:** Rents are reliable but arbitrary in price; occasionally pays more than the cheapest verified offer.

9. **The GPU money path has no unit test** (`src/lib/gpu/store.ts`, `src/lib/gpu/lifecycle.ts`)
   - **What this is:** Uptime billing, balance clamping, destroy-on-idle and destroy-on-empty.
   - **Problem:** No test exercises `debitGpu` or `reconcileGpuPod` — findings 1 and 4 are exactly what one billed-window test would have caught. The analyzer and catalog do have tests.
   - **Fix:** One test: rent at T0, tick at T0+30s with a balance, assert one 30s debit and the clock advance; tick again, assert the second window only.
   - **If we skip it:** The next billing change ships the same class of bug unnoticed.

10. **GPU sizing ignores the context it just read** (`src/lib/gpu/analyze.ts:22,253`)
   - **What this is:** `analyzeReadme` reads the model's real context length; `recommendGpus` sizes the KV cache.
   - **Problem:** Sizing uses the exported constant `TARGET_CONTEXT = 262144`, not the analyzed `contextTokens`. A 128K model is sized (and priced) for 256K. `TARGET_OUTPUT` is exported dead.
   - **Fix:** Pass the analyzed context into `recommendGpus`; delete `TARGET_OUTPUT`.
   - **If we skip it:** Smaller-context models are over-provisioned and over-priced.

11. **Vast API calls will throttle at a handful of concurrent users** (`src/app/api/gpu/clusters/route.ts:26`, `src/lib/gpu/UserPodController.ts:16`)
   - **What this is:** Live pricing, rental status, and the billing clock all call the vast.ai console API, which is rate-limited to roughly one request per second for the whole account.
   - **Problem:** One portal model select fires up to 12 parallel searches; every open My-GPU modal reconciles (a vast call) each 10s poll; every rental's DO alarm pings vast every 30s. Two or three users doing this at once will throttle; live prices fall back to catalog estimates and billing ticks degrade to the health-check fallback.
   - **Fix:** Cache live prices for a few minutes (shared, e.g. a DO or the existing host-learn pattern), and cap concurrent offer searches.
   - **If we skip it:** Prices silently become estimates and billing precision drops exactly at peak usage.

12. **The My-GPU modal disagrees with the portal** (`src/app/api/gpu/options/route.ts:26-31`)
   - **What this is:** The chat's My-GPU modal lists clusters and pack prices from its own endpoint.
   - **Problem:** It returns every catalog cluster and every built-in `MODELS` entry at catalog pricing — not the offered models, not `clustersForModel`, not live prices. The same model+GPU shows different prices in the portal and the chat modal.
   - **Fix:** Serve the modal from the same `/api/gpu/clusters` flow (per-model, filtered, live).
   - **If we skip it:** Two UIs quoting different prices for the same thing; support burden.

## Nice to have

13. **Dead props chain in the admin page** (`src/app/admin/page.tsx:16-27`, `src/app/admin/admin-client.tsx:57-162`)
   - **What this is:** `catalogModels` and `clusters` are computed in the page, passed to the client, and never rendered — the checkbox grid and catalog select they fed were removed.
   - **Problem:** `clusterLabel` (line 162) has no caller; `clusterChoices` and `MODELS` imports in the page exist only to build the dead props.
   - **Fix:** Delete the props, the imports, and `clusterChoices` from `offered-models.ts`.
   - **If we skip it:** ~30 lines every reader must rule out.

14. **Minor dead code from the lost fetch** (`src/app/portal/portal-client.tsx:75-76`, `src/app/globals.css:472-483`, `src/lib/gpu/analyze.ts:23`)
   - **What this is:** `clustersLoading`/`clustersError` state, the `.spinner` CSS, and the exported `TARGET_OUTPUT`.
   - **Problem:** None are read until finding 2 restores the fetch (the state and CSS come free with it); `TARGET_OUTPUT` has no reader at all.
   - **Fix:** Comes free with fix 2; delete `TARGET_OUTPUT`.
   - **If we skip it:** Dead lines that mislead the next reader.

---

**Verdict:** fix 1–4 first — they are all money: 1 and 4 over-bill users, 3 misprices, 2 blocks the purchase flow entirely. Then 5 and 6 close the product gaps.

**Lean: about −60 lines possible** (finding 13's dead chain ~30, 14's dead state/CSS/constant, plus the now-redundant `weightsGb` field on the analysis once `weightsByQuant` is the only source).

**Not checked:** the Runpod rollback path beyond its interface, the chat client UI internals, `auth.ts` provider internals (the middleware config was read), the mailer and telemetry sinks, CSS beyond the new rules, and the docs. 171 tests pass and `tsc` is clean on the current tree. Live vast.ai and Hugging Face calls were exercised during development but not re-run for this audit.