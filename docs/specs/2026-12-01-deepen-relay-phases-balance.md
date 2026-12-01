# Deepen seven modules on the money and chat paths

Architecture review: `/tmp/architecture-review-20261201-222520.html` (rev 2, 7 candidates). This spec turns that review into one shippable change set, and resolves the two candidates that review marked *worth exploring* by research.

## Problem Statement

Seven shallow spots sit where the product takes money or serves chat. Each one lets a fact be owned twice.

- The BTCPay relay worker's gate (token, onion shape, `/api/` prefix) has no test at all, while the Node relay's identical rules have three. The gate and the SOCKS client share one module, so the gate cannot be exercised without a socket.
- During the thinking phase the page says "nothing is charged". The meter started seconds earlier. Copy about money states the wrong mechanism.
- The billed-request module owns the gate and the teardown but not the call between them, so the credential contract and the delta loop are written twice, once per route.
- A chat stream has no identity. Navigating mid-stream writes tokens into another thread or throws, and either way the user is told "connection lost".
- The account balance has five writers and four thresholds (900s / 900s / 1s / exactly 0), plus a second client-side countdown that can disagree with the chip beside it.
- Turnstile's reset path runs its own unmount cleanup, removes the widget, then returns early, so the signup form polls a ref that can never fill and silently falls back to `/login`.
- The declared schema is written three times: the declaration, a hand-kept table list, and migrations that re-add columns the declaration already has. The test that guards it asserts source text, which the repo's own standards forbid.

## Solution

Each fact gets one owner. The user-visible effects: a billed wait is described as billed, a second tab or a navigation cannot corrupt a thread, the balance shown in two places on one screen agrees, signup does not drop to `/login` after a successful account creation, and the relay's security rules are covered by tests.

## User Stories

1. As a paying user waiting through a long thinking phase, I want the page to say the wait is billed, so that I am not surprised by a debit I was told would not happen.
2. As a user who opens another chat while a reply is streaming, I want the stream to stop writing into the thread I left, so that no thread shows another thread's tokens.
3. As a user who clicks "+ New chat" mid-stream, I want the page not to report a fake connection failure, so that I trust the error when it is real.
4. As a user, I want the low-balance banner and the sidebar countdown to show the same number, so that I can plan a top-up.
5. As a user, I want the portal's Chat button to agree with the chat page about whether I have time left, so that "spent" means the same thing on both screens.
6. As a user whose balance reaches zero mid-session, I want the same redirect rule everywhere, so that I am not bounced from one page but left parked on another.
7. As a user signing up with a captcha enabled, I want the sign-in after account creation to use a fresh captcha token, so that I land in the portal instead of at a login page.
8. As a user on a slow connection, I want a stream parse failure to report the actual problem, so that "connection lost" is not shown for a malformed frame.
9. As the operator, I want the relay to refuse a request without its token before any socket opens, so that an unauthenticated caller cannot consume a Tor circuit.
10. As the operator, I want every relay refusal path covered by a test that does not need `workerd`, so that a gate regression fails CI instead of the first live purchase.
11. As the operator, I want a non-onion target to refuse to start and to refuse per-request, so that payment traffic cannot silently leave on clearnet.
12. As the operator, I want the two relays to share one gate vocabulary, so that a rule added to one is not forgotten in the other.
13. As a developer, I want the bearer credential built in one module, so that a credential change is one edit.
14. As a developer, I want the OpenAI delta loop written once behind the billed-request interface, so that stop-loss and metering are exercised by both routes' tests.
15. As a developer, I want the declared schema to be the only table list, so that adding a table needs one edit.
16. As a developer, I want the schema test to assert a materialised database instead of source text, so that it fails when a column is missing and survives a rename.
17. As a developer, I want each deepened module tested through its interface, so that internals can change without breaking tests.

## Implementation Decisions

- **Stream phase is a value.** The chat stream emits a phase from a closed set rather than a free-form string. Copy lives beside the phase definition, next to the billing rule, and the client renders `phase` with no string surgery. Unknown phases render nothing.
- **A chat stream has an identity.** A generation id and an `AbortController` per send. Navigation and new-chat cancel the active stream. Late frames for a cancelled generation are dropped, not dispatched.
- **Frame dispatch sits beside the parser.** The five-event mapping moves next to the frame parser and is tested there, so the parser and the thing that consumes it share one seam.
- **Balance state is derived, once.** One module owns the threshold and returns a discriminated state (`ok` / `low` / `spent`, plus an unknown state before the first read). The chat page has one writer path; the portal derives its badge from the same function. The second countdown in the banner is removed in favour of the server-fed value.
- **Turnstile answers a token request.** The widget exposes a request for a fresh token that resolves when the token arrives or rejects on timeout. The reset effect is separated from the teardown effect so a reset cannot run `remove`. The signup form awaits that request instead of polling a ref.
- **The relay gate is its own module.** A pure decision function over a request and configuration returns a discriminated result: health, forward with a path, or refuse with status and body. The worker's fetch handler becomes a thin translator from that decision to a `Response`. The SOCKS client stays where it is.
- **One bearer header builder.** The inference module exports the auth header construction; both the chat model call and the llama-ui passthrough use it.
- **One OpenAI stream pump.** The billed-request module exports a helper that reads an OpenAI-compatible SSE body, calls a per-delta observer, and returns the captured assistant text. Both routes use it; `/api/chat` turns deltas into SSE frames, llama-ui passes bytes through and captures content.
- **The declared schema is the only table list.** The required-table list is derived from the declaration. The ordered changes remain a compatibility pass for databases that predate a column; they are not a second declaration. The schema test asserts a materialised database and its columns.
- No new seams are introduced beyond the relay gate; every other change reuses an existing seam.

## Testing Decisions

A good test drives the module's interface with a concrete input and asserts what a caller can observe: a returned decision, a value read back, an effect on an external boundary. It must fail when the behaviour breaks and survive an internal rename. Source-text assertions are not tests here.

- **Stream phase:** the phase module maps each phase to copy and renders nothing for an unknown phase; the route emits a known phase before the first token.
- **Chat stream identity:** a send then a navigation leaves the other thread unchanged and reports no connection error. Prior art: `tests/sse-events.test.ts` for the parser, extended to the dispatch.
- **Balance:** the state function's three boundaries; the portal badge and the chat chip derive from the same function.
- **Turnstile:** the widget's request-a-token interface resolves with a token when the fake API calls back, and a reset does not remove the widget. The fake Turnstile API is injected, so no DOM library is required.
- **Relay gate:** token refusal before forwarding, non-onion refusal, `/healthz`, non-`/api/` refusal, and a forward decision carrying the path. Prior art: `tests/relay.test.ts` covers the same rules for the Node relay.
- **Schema:** a database materialised from the declaration has exactly the declared tables and columns; the ordered changes replay as already-applied. Prior art: `tests/db-schema.test.ts`.
- **Billed request:** the stream pump captures assistant text and reports each delta in order; stop-loss still aborts at the starting balance. Prior art: `tests/billed-stream.test.ts`.

## Out of Scope

- The payment-rail seam, the chat-lock billing clock, and the transcript module from the earlier review. They remain unbuilt and are recorded in that review.
- Merging the two relay implementations into one deployable. Only the gate vocabulary is shared.
- Any change to pricing, model serving, or purchase semantics.
- A DOM test library. The Turnstile test injects a fake API instead.

## Further Notes

- ADRs do not exist yet. The nearest decision record is `docs/specs/2026-11-30-deepen-core-modules.md`.
- Research for this spec: Turnstile documents `reset(id)` for a live widget and `remove(id)` to destroy it (`developers.cloudflare.com/turnstile/get-started/client-side-rendering/`). The current component calls `remove` on a reset, then returns early because the widget id is null.
- Glossary terms introduced by this work: stream phase, relay gate, balance state.
