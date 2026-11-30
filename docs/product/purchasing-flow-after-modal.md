# Purchasing flow after Modal: analysis and recommendations

Status: analysis, no code changed. Grounded in the deployed code at `30a877a`.

## The premise, tested

The request assumes the GPU selector is redundant because Modal serves the model. The code says the selector sells something else.

| | Shared time credits | Per-GPU packs (the selector) |
|---|---|---|
| What it bills | Model seconds at **$6.36/h** (`src/lib/pricing.ts:25`) | Rental **uptime** at the live vast rate × 1.2 (`src/lib/gpu/catalog.ts:42,88`) |
| Where it is sold | Chat → Buy time credits, and low-balance banner (`buy-credits-modal.tsx`) | Portal model select → cluster table → that cluster's packs; Chat → My GPU modal |
| What pays for a chat | `users.balance_seconds` | `gpu_balances` for that cluster |
| Backend | Modal `qwen38`, one shared container | A dedicated vast.ai instance the user rents |

So the selector is **not** the shared-model picker. It is the entry point to a second product: a private GPU rental that outlives and bypasses Modal.

What *is* redundant, and what the selector makes confusing, is different:

1. **The portal's purchase card cannot sell shared credits at all.** With no model selected, `activeTiers` is `tiers.map(cents: -1)` (`portal-client.tsx:95`), which renders `$--` and a disabled Buy. A logged-in user who only wants time credits cannot buy them from `/portal`; the working path is inside `/chat`. That is the real broken flow, and Modal makes it more visible because Modal is the default experience.
2. **Two prices for similar-sounding things.** `$6.36/h` of model time versus `$X/h` of GPU uptime. The portal calls both "credits". A user reasonably reads the selector as "which GPU runs my chat".
3. **Two overlapping model pickers.** The portal asks "Model to run" and the My GPU modal asks "Model" again (`my-gpu-modal.tsx:175`), for the same catalogue.
4. **A dedicated rental silently takes over chat.** `dedicatedTarget` returns the rental first and `openBilledRequest` gates on its pack balance, so a user who buys a pack stops spending their time credits and their chat now runs on a box that bills while idle.

## Recommendation: do not delete the selector

Deleting it would remove the only path to a paid product and strand every purchased pack. The correct move is to **stop presenting it as the primary purchase**, and give it its own clearly-named surface.

### What to remove

- The portal's model/cluster selector as the *default* purchase view.
- The duplicate "Model" select inside My GPU; it should inherit the portal/chosen model.
- The word "credits" for GPU packs. Packs are **rental hours**, priced per hour of uptime, and they do not extend chat time.
- The "shared-pool pricing in the My GPU modal is unaffected" sentence in the portal's unavailable state (`portal-client.tsx:237`), which implies the modal sells shared credits. It does not.

### What to retain

- The entire pack purchase and rental machinery (`purchases.cluster_id`, `gpu_balances`, `startGpuPod`, the UserPodController clock). It works and it is paid for.
- The live vast quote as the only price source (`quoteCluster`). No catalogue estimates.
- "My GPU" as a place in chat, renamed to state what it costs per hour and that it bills while idle.

### What to replace

- **Portal default view:** the shared time-credit card, priced at $6.36/h, with a single line offering "Need a private GPU? See dedicated rentals" that expands the selector.
- **Two-SKU price display:** one table with both products, each labelled by what is billed — "model time" versus "dedicated GPU uptime, bills while the instance exists".

## End-to-end cycle, by segment

### Segment A: casual chatter (one thread, minutes a day)

Cycle: land → sign up → chat until the balance nears zero → low-balance banner → Buy time credits → pay → back to chat.

- Keep: banner → in-chat purchase, which already works and is the shortest path.
- Remove: any suggestion of picking a GPU. They never touch it.
- Add: the first-message experience must not mention cold starts. Today a cold Modal container streams `model_loading` for minutes; the status line is honest but the wait is unexplained. Say "waking the shared model, first reply takes a minute" once, and only when the warmup actually polls.
- Failure they will hit: Modal cold start exceeding the warmup poll. They see `pod warmup timed out` after 300 s. Reword for the Modal path: this is not an error, it is a slow start, and the retry is free because billing only begins at the first token.

### Segment B: heavy shared user (long sessions, buys multi-hour blocks)

Cycle: portal → wants more hours → **currently blocked**, because the portal cannot price shared credits without a model selection.

- Replace: portal default is the shared card with 1h–120h blocks and the tier discounts.
- Add: a "top up" action that survives a mid-stream purchase. The chat lock is per account, so a purchase during a stream is fine, but the page must not lose the thread.
- Edge case: tier discounts mean the largest block is cheapest per hour; show the effective rate per row, not "85% of base", which requires arithmetic.

### Segment C: dedicated-rental buyer (wants a private box)

Cycle today: portal → pick a model → pick a cluster → pick hours → pay → go to chat → My GPU → Start instance → wait tens of minutes → chat routes to their box.

- Replace: this becomes its own surface with one honest summary before payment: "This rents a GPU that runs until you stop it. It bills by the hour, including while you are not chatting. Idle timeout stops it after N minutes."
- Remove: auto-rent on purchase confirmation (`autorent.ts`), or make it opt-in. Buying hours should not silently start billing a box that tears down on idle.
- Add: a running-cost readout (hours remaining, current rate, projected stop time) wherever the rental appears. The status already carries the balance; surface it as money, not seconds.
- Edge case: they buy a pack for cluster X while renting cluster Y. Today the purchase is credit-only and the rental is untouched. Say so on the confirmation.

### Segment D: operator/admin

- Keep: model management at `/admin`, live-offer pricing, deposit reconciliation.
- Add: a single dashboard showing, per product, revenue versus cost. Time credits are priced against one H200; packs are priced against live vast offers. Those two margins are currently unmeasured against each other, and the $6.36/h number assumes dense sessions (documented in `pricing.ts`).

## How users should understand resource allocation after the selector is gone

Three sentences, repeated wherever money is spent:

1. **Chat runs on the shared model.** Time credits buy model seconds at $6.36/h. No GPU choice is involved.
2. **A dedicated GPU is a separate rental.** You rent one box, it runs until stopped, and it bills by the hour whether or not you are chatting.
3. **A rental takes over chat while it is running.** Its pack pays for it; your time credits are untouched until it stops.

That third sentence is the one users will be surprised by, and it is the one the code enforces (`dedicatedTarget` wins).

## Edge cases and error states

| Situation | Today | Should be |
|---|---|---|
| Portal, no model selected | `$--`, Buy disabled | Shared time-credit card, fully purchasable |
| Vast market unpriced | Checkout withheld; message mentions shared pricing "unaffected" | Explicit "dedicated rentals unavailable right now"; shared purchase still fully available |
| Underpaid / expired purchase | Badge on the purchase row | Plus a one-click retry at the current price, since live prices move |
| Rental running, pack nearly empty | Instance destroyed at zero, no warning | Warn before teardown; the tick knows the remaining seconds |
| Rental out of credits mid-stream | Stream errors | Keep the stream, stop at the balance, message that the rental ended |
| Modal cold start > warmup timeout | `pod warmup timed out` | "Still waking; retrying" and a free retry |
| Second tab sends while streaming | 429, nothing persisted (fixed) | Keep; also focus the existing stream |
| Admin adds a model with no cluster match | Empty cluster list | Explain which parameters exclude every cluster, from the captured config |

## Per-user Modal application instances

Requested, so here is the practical shape and the honest limits.

**What not to build: one Modal app per user.** Modal apps are deployment units under one workspace; a per-user app means per-user deploys, per-user secrets, and a control plane this project would have to own. A hundred users would be a hundred deployments to keep in sync. The per-user isolation the idea is reaching for is already available per **container**.

**Recommended shape, in effort order:**

1. **Request-scoped sandbox (recommended first).** A Modal Sandbox is an isolated container with its own filesystem and network, created per session, with a GPU attached. That gives a user their own process, their own KV cache, and their own weights copy, without owning a deployment. It fits the existing `inference.ts` seam: `modelChat` already takes a `target`, so a sandbox endpoint slots in exactly where the vast rental does today. Cost is the same H200 hour, but it starts in seconds from a pre-warmed image rather than tens of minutes.
2. **Per-user function parameter.** Modal functions can be parameterised; one `serve(user_id)` function with `input` scoping gives each user a dedicated container from the same deployment, with sticky routing keeping their session together. Cheaper to operate than (1) because there is one image and one deploy, but isolation is weaker: they share the workspace's network and any mounted volumes.
3. **Full per-user app (not recommended).** Only defensible if a user needs their own secrets, their own domain, and their own spend cap enforced by Modal rather than by this app. The operator would need a provisioning loop creating and destroying apps; the failure modes (orphaned apps, quota exhaustion) are new work this product does not need yet.

Whichever is chosen, the product seam is the same one already there: `RentalPort`. A Modal-sandbox adapter would implement `create`, `inspect`, `destroy`, `healthy`, and be indistinguishable from the vast adapter to rental policy. That is the payoff of the split landed in `d6ca228`.

**Tradeoffs to state plainly:**

- A sandbox per user multiplies cost by concurrency. With one H200 and 20 users, ten concurrent sandboxes is ten GPUs. Pricing at $6.36/h assumes a single shared container; per-user isolation breaks that assumption and needs a new price.
- Cold start moves from "minutes of model download" (vast) to "seconds of image start" (Modal) only if the weights live in a pre-built image or a mounted volume. That is an image-size cost paid on every start.
- Isolation does not mean privacy if the same weights image sits in one workspace; state the sharing explicitly in the privacy page, which already names the model host.

## Prioritized recommendations

| # | Recommendation | Rationale | Tradeoff |
|---|---|---|---|
| 1 | Make the portal default a purchasable shared time-credit card | The flow is currently broken for anyone who does not want a GPU; Modal makes this the common path | Portal loses its "pick a model" first impression |
| 2 | Rename GPU packs to rental hours and separate the surface | Two SKUs priced per different units, both called "credits", cause mis-buys | A second navigation concept |
| 3 | State the three allocation sentences at every spend point | The rental-takes-over-chat rule is surprising and enforced in code | Copy work across three screens |
| 4 | Turn auto-rent into an opt-in | Buying hours should not start billing a box | One extra click for the dedicated buyer |
| 5 | Surface rental cost as money and time left, with a teardown warning | The clock already knows; users currently infer it from a seconds count | One more read on a 30 s tick |
| 6 | Reword the Modal cold-start states | First reply after idle takes minutes and currently looks like a failure | None |
| 7 | Prototype the Modal sandbox adapter behind `RentalPort` | It is the real answer to "my own instance", at seconds not tens of minutes | Multiplies GPU cost by concurrency; needs its own price |
| 8 | Per-user Modal function with sticky routing, only if (7) proves too costly | One deploy, cheaper operations | Weaker isolation |
| 9 | Per-user Modal apps | Only for per-user secrets or hard spend caps | New control plane, new failure modes; do not start here |

## What I verified versus inferred

Verified in code: the two SKUs and their prices, the portal's `$--` block, the duplicate model selects, `dedicatedTarget` precedence, auto-rent on confirmation, the 429-with-no-persistence behaviour, the lock TTL.

Not verified: Modal Sandbox GPU pricing and per-request cold-start figures. `modal.com/docs/guide/sandboxes` and the sticky-session page are reachable, but their bodies did not extract into readable text here, so treat the sandbox recommendation as **directionally right, cost unmeasured**. Any decision on recommendation 7 should begin with one measured sandbox start on the current image.
