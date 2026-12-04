# BTCPay Tor relay, Worker edition

The BTCPay server answers only on its onion. The Worker runtime cannot open a
Tor circuit on its own: `workerd` has no SOCKS client and cannot resolve a
`.onion` name. This Worker supplies the missing SOCKS5 hop.

```
app --> this Worker --socks5h--> Tor host --> <onion>.onion
```

Put the Tor host somewhere separate from the BTCPay server. The Worker's egress
address is a shared Cloudflare address, so no single party holds the server's
identity and the onion together. That is the point of this placement.

## Contract

| Rule | Behaviour |
| --- | --- |
| Target | `BTCPAY_ONION` must be a v3 onion (56 characters, `.onion`). |
| Auth | Every request needs `x-relay-token`; `/healthz` answers `ok`. |
| Paths | Only `/api/...` is forwarded. Everything else answers 404. |
| Credentials | `Authorization` is forwarded untouched. This Worker never holds the BTCPay API key. |
| Framing | Hop-by-hop headers are stripped; the request body gets a `content-length`; chunked responses are decoded before they reach the caller. |

The relay token is separate from the store key on purpose. `RELAY_TOKEN`
authenticates the caller to this Worker. `BTCPAY_API_KEY` authenticates the
Worker's request to BTCPay and stays with the app.

## Deploy

```sh
npx wrangler deploy -c workers/btcpay-relay/wrangler.jsonc

npx wrangler secret put BTCPAY_ONION    -c workers/btcpay-relay/wrangler.jsonc
npx wrangler secret put TOR_SOCKS_HOST  -c workers/btcpay-relay/wrangler.jsonc
npx wrangler secret put RELAY_TOKEN     -c workers/btcpay-relay/wrangler.jsonc
# Optional: TOR_SOCKS_PORT, default 9050
```

Then on the app:

```sh
BTCPAY_URL=https://btcpay-relay.<account>.workers.dev
BTCPAY_RELAY_TOKEN=<the same RELAY_TOKEN>
```

## What the tests cover, and what they do not

`tests/socks.test.ts` runs the SOCKS5 client and the HTTP framing in Node
against a real local TCP proxy. It asserts the properties a payment path needs:
the onion name reaches the proxy unresolved, hop-by-hop headers are stripped, a
body is framed, a declared length does not hang, and a chunked body decodes.

It does not run `workerd`. The deployed runtime is exercised by hand and by the
first real purchase. CI runs the Node tests only, so a runtime-only regression
would reach production before a test caught it. That is the trade for a suite
that finishes in seconds.

The Node relay in `../btcpay-relay.mjs` is the fallback when a Worker cannot be
used; it has its own subprocess-free tests in `tests/relay.test.ts`.

`tests/relay-conformance.test.ts` runs one admission table against both
editions, so the two gates cannot drift. The onion is validated per request
here because a Worker receives its secrets at runtime; the Node relay refuses
at startup instead. That difference is deliberate and asserted there.
