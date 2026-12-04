# The two relays stay separate, held equal by a conformance table

`workers/btcpay-relay` (workerd) and `scripts/relay/btcpay-relay.mjs` (Node)
both implement the BTCPay Tor relay, and both will keep doing so. They are not
merged: the transport code genuinely differs (one uses `cloudflare:sockets`
and workerd's fetch model, the other Node's `http`/`net`), each has its own
tests, and only one is deployed at a time (`BTCPAY_URL` points at whichever).

Their admission decision is duplicated and `tests/relay-conformance.test.ts`
runs one table against both `admit` functions, so a rule added to one gate and
missed in the other fails CI. Neither gate may grow a rule the table does not
cover.

## Consequences

- `Authorization: Bearer` is no longer accepted by the Node relay. One
  credential header (`x-relay-token`) on both; the Bearer branch existed only
  in Node and only for `/healthz`, an asymmetry nothing used.
- The onion predicate is the Worker's v3 rule (56 base32 characters) in both.
- The two differ deliberately on when a bad onion is refused: the Node process
  refuses at startup, the Worker refuses per request because its secret arrives
  at runtime. The conformance table asserts this as a difference rather than
  pretending the gates are identical.
