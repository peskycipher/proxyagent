# Modal apps

## `btcpay_tor_relay.py` — the Tor hop for the payment rail

The Cloudflare Worker cannot speak Tor (no SOCKS client, no `.onion`
resolution), so XMR purchases route through this app:

```
Worker --https--> btcpay-tor-relay --socks5h--> tor --> <onion>.onion
```

It is CPU-only and separate from the GPU app on purpose: a payment hop must not
compete with inference for capacity, and its egress address belongs to neither
the BTCPay host nor Cloudflare.

`modal deploy scripts/modal/btcpay_tor_relay.py`, with the Modal secret
`btcpay-tor-relay` holding `ONION_URL` and `RELAY_TOKEN`.

Three things this app gets right that are easy to get wrong:

- **`asgi_app`, not `web_server`.** A `web_server` fronting a node child process
  answered Modal's own retry redirect instead of the relay; requests never
  reached it. `asgi_app` puts the relay in the request path.
- **Blocking I/O runs in a thread pool.** Doing SOCKS on the event loop starves
  Modal's health checks and the container is killed mid-request.
- **The relay owns `Authorization`.** Modal's gateway wants
  `Authorization: Bearer <proxy token>`; BTCPay wants
  `Authorization: token <api key>` on the same request. The app sends the
  gateway bearer there and BTCPay's key in `x-btcpay-token`; this hop turns that
  into BTCPay's header. The app sets `BTCPAY_RELAY_AUTH` for the gateway.

The onion is a Modal secret. No log line names it, and `Onion-Location` (which
BTCPay sets on proxied responses) is stripped before the response leaves.

# Model backends

Two apps serve the same GGUF volume (`qwen38-gguf`), because the engine decides
whether this model is usable.

| File | Engine | GPU | Measured (2026-12-01) |
| --- | --- | --- | --- |
| `qwen38_strata.py` | Strata 0.2.23 | RTX-PRO-6000 | prefill **362 tok/s**, decode **150 tok/s** |
| `qwen38.py` | llama.cpp b12868 | H200 | prefill 0.40 tok/s, decode 0.96–2.71 tok/s |

Production is `qwen38_strata.py`. See the docstring in `qwen38.py` for why
llama.cpp cannot serve this pack at interactive speed and why the resident
`per_layer_token_embd` experiment did not help.

## Deploy

```sh
modal deploy scripts/modal/qwen38_strata.py
modal app list                     # qwen38-flash-next-strata deployed
```

`serve` has `requires_proxy_auth=True`: this workspace blocks unauthenticated
URLs. One credential covers both checks, because both accept the same value —
the workspace proxy token, `wk-<id>.ws-<secret>`:

| Header | Checked by |
| --- | --- |
| `Authorization: Bearer wk-<id>.ws-<secret>` | Modal's gateway, then Strata's `API_KEY` |

The proxy token is passed to the container as `LLAMA_API_KEY` (Modal secret
`qwen38-api-key`) and to the Worker as `LLAMA_API_KEY`, so a request carries
the same bearer value through both layers. Modal documents that joined bearer
form, so nothing has to split the pair into `Modal-Key`/`Modal-Secret`.

The secret is read when a container starts. After rotating it, stop the running
container (`modal container list`, then `modal container stop <id>`) or the old
key stays enforced until the container scales down.

## Worker secrets

```sh
npx wrangler secret put LLAMA_SERVER_URL   # https://peskycipher--qwen38-flash-next-strata-serve.us-east.modal.run
npx wrangler secret put LLAMA_API_KEY      # the same wk-….ws-… proxy token
npx wrangler secret put LLAMA_MODEL_ID     # qwen38
```

`LLAMA_MODEL_ID` stays `qwen38`: Strata serves the loaded model under any name,
so the Worker contract does not change when the engine does.

## Verify

```sh
U=$(npx wrangler secret get LLAMA_SERVER_URL)   # or copy from the app list
curl -s -H "Authorization: Bearer <proxy token>" "$U/v1/models"
curl -s -H "Authorization: Bearer <proxy token>" -H 'content-type: application/json' \
  -d '{"model":"qwen38","messages":[{"role":"user","content":"Reply with exactly: READY"}],"max_tokens":32,"temperature":0}' \
  "$U/v1/chat/completions"
```

`/health` is unauthenticated inside the container, so a 200 there does not prove
the key. `/v1/models` does: it returns 401 for a wrong key.

## Measure before trusting a change

```sh
modal run scripts/modal/qwen38_strata.py::smoke
```

It prints the timings the container actually got. A change that cannot move
prefill or decode should not be described as a speed-up.

## GPU options (Modal list prices, `modal billing rates`, 2026-12-01)

Shard 1 (the transformer weights) must be resident; shard 2 (28.8 GB n-gram
table) can stay on disk or join it. Budget ~55 GB plus the KV cache.

| GPU | VRAM | $/hour | llama.cpp | Strata |
| --- | --- | --- | --- | --- |
| T4 | 16 GB | 0.59 | no, weights exceed VRAM | no |
| L4 | 24 GB | 0.80 | no | no |
| A10G | 24 GB | 1.10 | no | no |
| L40S | 48 GB | 1.95 | no, shard 1 is 55 GB | no |
| A100-40GB | 40 GB | 2.10 | no | no |
| A100-80GB | 80 GB | 2.50 | fits, ~3 tok/s | no, no sm_80 kernels |
| **RTX-PRO-6000** | **96 GB** | **3.03** | fits, ~3 tok/s | **yes, 150 tok/s** |
| H100 | 80 GB | 3.95 | fits, ~3 tok/s | no, no sm_90 kernels |
| H200 | 141 GB | 4.54 | measured 2.71 tok/s | no, sm_100 |
| B200 | 183 GB | 6.25 | fits, ~3 tok/s | no, sm_100 |
| B300 | 192 GB | 7.10 | fits, ~3 tok/s | no, sm_103 |

"no" for Strata means the cuda13 image ships kernels for sm_75/86/89/120 only
and refuses to start on other architectures; it is a packaging fact, not a VRAM
one. RTX-PRO-6000 is the only Modal GPU that serves this pack at interactive
speed today, which is why it is the default.

The sold rate in `src/lib/pricing.ts` is `$4.10/h`, which is
`Math.ceil(3.03 * 1.35 * 100) / 100`. If the serving GPU changes, update
`MODAL_GPU_COST_USD_PER_HOUR` and `PRICE_PER_HOUR_USD` together; the test pins
the derivation so a stale price fails the suite.
