# BTCPay's identity never leaves the relay or the server

The BTCPay instance runs on a host whose only public face is a v3 onion. The
app talks to it through a relay, and the onion exists in exactly two places:
the BTCPay host's own config and the relay's `ONION_URL`/`BTCPAY_ONION` secret.
This ADR states the rule the code enforces and the places a leak can still
originate outside this repo.

```
Worker/app --https--> relay --socks5h--> Tor --> <onion>.onion
```

## What the app enforces (`src/lib/btcpay.ts`)

- `BTCPAY_URL` is relay-only. An onion URL, an `http://` URL, and a relay URL
  without `BTCPAY_RELAY_TOKEN` each make `btcpayConfig()` return `null`, which
  hides XMR from the coin picker. None of them degrades to a direct hop.
  `http` is refused because it can only be a direct connection to some
  server, and this rail has no direct transport to fall back to.
- Every URL is checked against the approved relay origin before it is fetched
  (`approvedUrl`): same origin as `BTCPAY_URL`, path under `/api/`, and never a
  hidden-service name. The fetch then uses `redirect: "follow"` and asserts the
  URL it landed on, because Modal's gateway answers a cold container with a
  same-origin `303` retry that `redirect: "manual"` cannot expose and
  `redirect: "error"` turned into a failed purchase. Following is bounded by the
  origin check rather than by the redirect mode: the runtime can only land on
  an origin already approved, and `x-btcpay-token` is never sent anywhere else.
  A redirect to an unapproved origin is refused before the second connection is
  made, which is the property this ADR exists to keep.
- `BtcpayInvoice` carries only `id`. BTCPay's `checkoutLink` is built from
  BTCPay's externally-configured URL, which on this deployment can be the
  onion; nothing reads it, and it is not part of the contract.
- Upstream error bodies are redacted before they become log/alert fields, by
  shape (`[a-z2-7]{56}\.onion`) rather than by value, because this process
  never holds the configured onion and has nothing to compare against.

## What the relays enforce

- Neither edition writes the onion to a log line (both `tor socks reachable`
  and `relay listening` were fixed).
- Both drop `Onion-Location`, and any response header whose value contains an
  onion, including a redirect's `Location`. `tests/relay-conformance.test.ts`
  runs one table against the Node predicate and the Worker predicate, so the
  two scrubbers cannot drift.

## What stays out of this repo

- `BTCPAY_ONION`, `ONION_URL`, `BTCPAY_RELAY_TOKEN`, and `BTCPAY_API_KEY` are
  Worker secrets or a 0600 env file, never `wrangler.jsonc` vars and never
  commit. `.env.production` is gitignored; only `.env.example` is tracked.
- The Tor SOCKS endpoint is reached by hostname and the target is handed to it
  unresolved (SOCKS5h). A `.onion` name never reaches public DNS.

## Consequences and residual risk

- The relay host can see that a Tor client is talking to a particular onion.
  It cannot see BTCPay's clearnet address, which is the property the pay-server
  host relies on. Keep the relay off the BTCPay host; the Worker edition's
  README already says so.
- The app's hostname (`BASE_URL`) is necessarily visible to BTCPay, because
  BTCPay calls back to `/api/webhooks/btcpay`. That correlation is inherent to
  a push webhook and is not a leak of the BTCPay side.
- A BTCPay deployment that also serves a clearnet domain (the pay-server repo
  still supports one, and its `btcpay-server-init.sh` prints
  `https://${BTCPAY_DOMAIN}` alongside the onion) has an external identity
  that no client-side change here can hide. If the instance must stay
  anonymous, `FIREWALL_PUBLIC_HTTP`/`HTTPS` and the DNS record are the place to
  enforce it, and the inventory already sets both to false on the shipped
  host.
- An operator who registers a webhook with a clearnet URL, or who points
  `BTCPAY_URL` at a clearnet BTCPay, defeats every rule above. The code
  refuses those shapes where it can see them; it cannot see the store's own
  webhook config.
- This ADR covers the app and relay. It does not make the BTCPay host
  anonymous: its outbound traffic (Tor bootstrap, Monero daemon, package
  updates) still uses clearnet, as the pay-server docs state.
