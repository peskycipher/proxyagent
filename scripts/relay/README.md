# BTCPay Tor relay

The BTCPay server answers only on its onion address. The Worker runtime cannot
open a Tor circuit: `workerd` has no SOCKS client, and a `.onion` name has no
public DNS record. So the app cannot call BTCPay directly, and `btcpayConfig()`
refuses an onion `BTCPAY_URL` rather than failing at the first purchase.

This process is the missing hop. It runs on a host with Tor, forwards to the
onion over SOCKS5h, and exposes one HTTPS endpoint the Worker can reach.

```
Worker --https--> relay --socks5h--> tor --> <onion>.onion
```

## Contract

| Rule | Behaviour |
| --- | --- |
| Target | `ONION_URL` must be a `.onion` URL. Anything else refuses to start. |
| Tor | `TOR_SOCKS` must answer at startup. There is no direct fallback. |
| Auth | Every request needs `x-relay-token: <RELAY_TOKEN>`; `/healthz` also accepts `Authorization: Bearer`. |
| Paths | Only `/api/...` is forwarded. Everything else answers 404. |
| Credentials | `Authorization` is forwarded untouched. The relay never holds the BTCPay API key and logs no header value. |
| Method and body | Forwarded as received; the response streams back with its status and headers. |

Two separate secrets, on purpose. `RELAY_TOKEN` authenticates the caller to the
relay. `BTCPAY_API_KEY` authenticates the relay's request to BTCPay and stays
with the app. Sharing one value would make the relay a key holder for nothing.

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

The suite covers the three startup guards, the auth and path gates, and a
forwarding test against a SOCKS5 stand-in that asserts the onion hostname is
handed to the proxy unresolved (`socks5h`), not resolved locally.

`scripts/btcpay-store.sh` also reads the store through either path: give it the
onion and it uses Tor, or give it the relay URL plus `BTCPAY_RELAY_TOKEN`.
