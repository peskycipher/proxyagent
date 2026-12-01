#!/usr/bin/env bash
# Prints the BTCPay store settings that decide when an XMR invoice counts as
# settled, plus the store's webhook configuration.
#
# Why: the settlement condition depends on deployment state, not code. The
# Monero plugin marks a payment Settled once its confirmation count reaches the
# store's SpeedPolicy (HighSpeed 0, MediumSpeed 1, LowMediumSpeed 2, LowSpeed 6)
# and the invoice's PaymentTolerance decides whether a short payment still
# settles. Neither is readable from the repo, so
# docs/research/purchase-settlement.md can only call them deployment facts.
# This script reads them so the answer stops being a guess.
#
# Read-only. It issues two GETs and never writes.
#
# Requires env:
#   BTCPAY_URL      base URL. A public https:// URL, or an onion
#                    (http://<56-char>.onion)
#   BTCPAY_STORE_ID the store id
#   BTCPAY_API_KEY  an API key with:
#                     btcpay.store.canviewstoresettings
#                     btcpay.store.webhooks.canmodifywebhooks  (list only)
#
# Tor. An onion URL is reached through Tor, never clearnet. Set TOR_SOCKS to the
# Tor SOCKS port (default 9050). The proxy is used with hostname resolution
# delegated to Tor (`socks5h`), so the onion name is never sent to public DNS.
#
# An onion BTCPAY_URL with Tor unreachable FAILS instead of falling back to a
# direct request. A silent clearnet fallback would defeat the whole point.
#
# Usage:
#   ./scripts/btcpay-store.sh
#   ./scripts/btcpay-store.sh --json
#   TOR_SOCKS=9050 ./scripts/btcpay-store.sh

set -euo pipefail

: "${BTCPAY_URL:?set BTCPAY_URL (e.g. https://pay.proxyagent.rent)}"
: "${BTCPAY_STORE_ID:?set BTCPAY_STORE_ID}"
: "${BTCPAY_API_KEY:?set BTCPAY_API_KEY}"

MODE="${1:-}"
BASE="${BTCPAY_URL%/}"
API="$BASE/api/v1"
auth=(-H "Authorization: token $BTCPAY_API_KEY" -H "Accept: application/json")
# The relay takes its own credential, never the store key.
if [ -n "${BTCPAY_RELAY_TOKEN:-}" ]; then
  auth+=(-H "x-relay-token: $BTCPAY_RELAY_TOKEN")
fi

# Transport selection. Hostname decides, not a flag: an onion name is not
# resolvable in public DNS, so routing it anywhere but Tor cannot work, and a
# clearnet attempt would fail loudly at best.
#
# An https relay URL is reached directly; the relay owns the Tor hop.
TOR_SOCKS="${TOR_SOCKS:-9050}"
case "$BASE" in
  *.onion|*".onion:"*) route=tor ;;
  http://*|https://*) route=direct ;;
  *) route=direct ;;
esac

socks=()
if [ "$route" = "tor" ]; then
  # Fail closed: prove the proxy answers before any request, and never add a
  # direct fallback.
  if ! (exec 3<>"/dev/tcp/127.0.0.1/$TOR_SOCKS") 2>/dev/null; then
    echo "BTCPAY_URL is an onion, but no Tor SOCKS listener answers on 127.0.0.1:$TOR_SOCKS" >&2
    echo "start Tor (or set TOR_SOCKS), then retry. Refusing to send this request over clearnet." >&2
    exit 1
  fi
  socks=(--socks5-hostname "127.0.0.1:$TOR_SOCKS")
fi

get() {
  local path="$1"
  curl -sS --fail-with-body -m 30 "${socks[@]}" "${auth[@]}" "$API$path"
}

store=$(get "/stores/$BTCPAY_STORE_ID") || {
  echo "failed to read store $BTCPAY_STORE_ID from $BASE" >&2
  echo "check BTCPAY_URL, BTCPAY_STORE_ID, and that the key has btcpay.store.canviewstoresettings" >&2
  exit 1
}

# Webhooks need a different permission. A key without it answers 403, which is
# reported rather than treated as "no webhooks configured".
webhooks=$(get "/stores/$BTCPAY_STORE_ID/webhooks" 2>/dev/null) || webhooks='[]'

if [ "$MODE" = "--json" ]; then
  jq -n \
    --argjson store "$store" \
    --argjson webhooks "$webhooks" \
    '{
      store: {
        id: $store.id,
        name: $store.name,
        speedPolicy: $store.speedPolicy,
        paymentTolerance: $store.paymentTolerance,
        defaultPaymentMethod: $store.defaultPaymentMethod,
        defaultCurrency: $store.defaultCurrency
      },
      webhooks: [$webhooks[] | {
        id, url, enabled, automaticRedelivery,
        authorizedEvents: .authorizedEvents
      }]
    }'
  exit 0
fi

confirmations_for() {
  case "$1" in
    HighSpeed) echo "0 (1 if the transaction is RBF)" ;;
    MediumSpeed) echo "1" ;;
    LowMediumSpeed) echo "2" ;;
    LowSpeed) echo "6" ;;
    *) echo "unknown ($1)" ;;
  esac
}

speed=$(jq -r '.speedPolicy // "unset"' <<<"$store")
tolerance=$(jq -r '.paymentTolerance // 0' <<<"$store")

cat <<EOF
Transport
  $(if [ "$route" = "tor" ]; then
      echo "Tor SOCKS5h via 127.0.0.1:$TOR_SOCKS (hostname resolved inside Tor)"
    else
      echo "direct (BTCPAY_URL is not an onion)"
    fi)

BTCPay store  $(jq -r '.name // "(unnamed)"' <<<"$store")
  id                  $(jq -r '.id' <<<"$store")
  speed policy        $speed
  confirmations due   $(confirmations_for "$speed")
  payment tolerance   ${tolerance}% short of the invoice still counts as paid
  currency            $(jq -r '.defaultCurrency // "unset"' <<<"$store")

What this means for the purchase rail
  Settled credits at:  $(confirmations_for "$speed") confirmation(s)
  A payment is short when it is under $((100 - ${tolerance%%.*}))% of the price.

EOF

count=$(jq 'length' <<<"$webhooks")
if [ "$count" = "0" ]; then
  cat <<'EOF'
Webhooks
  none readable. Either the store has no webhook, or BTCPAY_API_KEY lacks
  btcpay.store.webhooks.canmodifywebhooks. The app needs one pointing at
  /api/webhooks/btcpay with InvoiceSettled in its authorized events.
EOF
else
  echo "Webhooks"
  jq -r '.[] | "  \(.url)\n    enabled=\(.enabled) redelivery=\(.automaticRedelivery) events=\(if .authorizedEvents.everything then "everything" else (.authorizedEvents.specificEvents // []) | join(",") end)"' <<<"$webhooks"
fi
