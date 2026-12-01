# Vendored vendor docs

`docs/*.md` mirrors pages from the CryptAPI documentation site. The copies are
here so the payment code can be read without network access, and so a claim in
code review points at text we can diff. They are unmodified vendor text.

The live site moved its paths. Every file below maps to the URL that answers
today; the old path most of them were copied from returns 404. Use the live URL
in code comments, and update this table when the copy is refreshed.

Fetched 2026-12-01.

| Vendored file | Live URL |
| --- | --- |
| `docs/convert.md` | https://docs.cryptapi.io/api/tickerconvert |
| `docs/custom-payment-flow-webhooks.md` | https://docs.cryptapi.io/webhooks/custom-payment-flow-webhooks |
| `docs/custom-payment-flow.md` | https://docs.cryptapi.io/get-started/custom-payment-flow |
| `docs/error-handling.md` | https://docs.cryptapi.io/get-started/error-handling |
| `docs/get-started.md` | https://docs.cryptapi.io/get-started |
| `docs/how-webhooks-work.md` | https://docs.cryptapi.io/webhooks |
| `docs/info.md` | https://docs.cryptapi.io/api/tickerinfo |
| `docs/ticker-convert.md` | https://docs.cryptapi.io/api/tickerconvert |
| `docs/ticker-create.md` | https://docs.cryptapi.io/api/tickercreate |
| `docs/ticker-estimate.md` | https://docs.cryptapi.io/api/tickerestimate |
| `docs/ticker-info.md` | https://docs.cryptapi.io/api/tickerinfo |
| `docs/ticker-logs.md` | https://docs.cryptapi.io/api/tickerlogs |
| `docs/ticker-qrcode.md` | https://docs.cryptapi.io/api/tickerqrcode |
| `docs/tickers.md` | https://docs.cryptapi.io/get-started/tickers |
| `docs/verify-webhook-signature.md` | https://docs.cryptapi.io/webhooks/verify-webhook-signature |

## Other upstream sources

- BTCPay Greenfield API, OpenAPI document:
  https://docs.btcpayserver.org/API/Greenfield/v1/swagger.json
- BTCPay Server source, pinned commits and file list: see the sources block in
  `docs/research/purchase-settlement.md`.
- CryptAPI `llms.txt`, which lists the current page set:
  https://docs.cryptapi.io/llms.txt

## Refreshing a copy

Fetch the live URL, then diff it against the vendored file. When a page moves,
update this table first: the table is the only place that knows the mapping, and
code comments point at the live URL rather than the vendored name.
