# BTCPay Tor relay (Node)

The BTCPay server answers only on its onion address. `btcpayConfig()` refuses an
onion `BTCPAY_URL` because the app cannot reach one directly.

This process is the missing hop. It runs on a host with Tor, forwards to the
onion over SOCKS5h, and exposes one HTTPS endpoint the app can reach.

**Prefer the Worker edition** at `workers/btcpay-relay/` when the app runs on
Workers. It needs no host of its own and keeps the server's identity away from
the Tor hop. Use this Node relay when a Worker cannot be used, or for local
reads.

```
Worker --https--> relay --socks5h--> tor --> <onion>.onion
```

## Contract

| Rule | Behaviour |
| --- | --- |
| Target | `ONION_URL` must be a v3 onion (56 base32 characters, `.onion`). Anything else refuses to start. |
| Tor | `TOR_SOCKS` must answer at startup. There is no direct fallback. |
| Auth | Every request needs `x-relay-token: <RELAY_TOKEN>`, including `/healthz`. |
| Paths | Only `/api/...` is forwarded. Everything else answers 404. |
| Credentials | `Authorization` is forwarded untouched. The relay never holds the BTCPay API key and logs no header value. |
| Method and body | Forwarded as received; the response streams back with its status and headers, minus the onion. |
| Anonymity | No log line names the onion. `Onion-Location` and any header value containing an onion are dropped from the response, because BTCPay advertises its own onion on proxied responses and a redirect's `Location` can carry the same name. |

Two separate secrets, on purpose. `RELAY_TOKEN` authenticates the caller to the
relay. `BTCPAY_API_KEY` authenticates the relay's request to BTCPay and stays
with the app. Sharing one value would make the relay a key holder for nothing.

The app refuses a relay URL without `BTCPAY_RELAY_TOKEN`, and refuses a plain
`http://` relay URL. Both are fail-closed: the coin picker hides XMR rather than
falling back to a direct hop that the onion gate never inspected.

## Run

```sh
ONION_URL=http://<56-char>.onion \
RELAY_TOKEN=$(openssl rand -hex 32) \
TOR_SOCKS=127.0.0.1:9050 \
PORT=8080 \
node scripts/relay/btcpay-relay.mjs
```

Then on the app:

```sh
BTCPAY_URL=https://<relay host>
BTCPAY_RELAY_TOKEN=<the same RELAY_TOKEN>
```

Put TLS in front of the relay. It speaks plain HTTP and expects a reverse proxy
or a tunnel to terminate HTTPS.

## What it costs

Every request pays the onion round trip, measured at about 1.8 s warm and 10 s
cold against the live server. `UPSTREAM_TIMEOUT` defaults to 60 s for that
reason. A purchase creation is a single call, so the latency sits on one button
press, not in the chat path.

## Verify

```sh
npm test -- tests/relay.test.ts
```

The suite covers the three startup guards, the auth and path gates, a
forwarding test against a SOCKS5 stand-in that asserts the onion hostname is
handed to the proxy unresolved (`socks5h`), and a response test asserting that
an `Onion-Location` header and any onion-bearing `Location` are dropped while
an unrelated header survives. It also asserts the relay's own log lines never
contain the onion.

`tests/relay-conformance.test.ts` holds this relay's admission decision equal to
the Worker edition's: the same table runs against `admit` in both files, so a
rule added to one and missed in the other fails CI. The one deliberate
difference is that this process validates the onion at startup (it can fail
early) while the Worker validates per request (its secret arrives at runtime).

`scripts/btcpay-store.sh` also reads the store through either path: give it the
onion and it uses Tor, or give it the relay URL plus `BTCPAY_RELAY_TOKEN`.
