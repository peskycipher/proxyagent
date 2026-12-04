"""Tor hop for the BTCPay rail, as a Modal ASGI app.

The Cloudflare Worker cannot speak Tor: workerd has no SOCKS client and cannot
resolve a `.onion` name. This app is the hop that can.

    Worker --https--> this app --socks5h--> tor --> <onion>.onion

Why an ASGI app and not `@modal.web_server` + a node child process
-----------------------------------------------------------------
Modal's `web_server` proxy fronts a port from outside the container. A Python
function that spawns node and blocks does not reliably stay in the request path:
the proxy answers its own retry redirect instead of the relay. `asgi_app` puts
the application itself in the request path, so there is no port, no child
process, and nothing for a supervisor to time out on. Tor is still a child
process (it is a daemon), but requests never cross a process boundary to reach
the relay logic.

Contract, identical to `scripts/relay/btcpay-relay.mjs` and to the Worker
edition's `gate.ts`, which `tests/relay-conformance.test.ts` holds equal:
  * `x-relay-token` is required on every path, including `/healthz`.
  * Only `/api/...` is forwarded; everything else answers 404.
  * The caller's `Authorization` is NOT forwarded: behind an authenticating
    gateway that header carries the gateway's bearer, and forwarding it would
    send the store an opaque token instead of an API key. The app sends BTCPay's
    key in `x-btcpay-token`; this hop turns that into `Authorization: token …`
    on the forwarded request. The relay still never stores the key -- it exists
    only for the duration of one request.
  * `BTCPAY_ONION` must be a v3 onion (56 base32 chars).
  * No direct fallback: without a reachable SOCKS port the app refuses to serve.

Anonymity, on the response path:
  * `Onion-Location` and any header whose value contains an onion are dropped.
    BTCPay advertises its own onion on proxied responses.
  * No log line names the onion.
  * The onion is a Modal secret, never an image layer or a build arg.

Secrets (Modal secret `btcpay-tor-relay`):
    ONION_URL    http://<56-char>.onion
    RELAY_TOKEN  the relay's own credential; the app sends it as x-relay-token

Deploy:
    modal secret create btcpay-tor-relay ONION_URL=... RELAY_TOKEN=...
    modal deploy scripts/modal/btcpay_tor_relay.py
"""

import json
import os
import re
import socket
import subprocess
import time

import modal

APP_NAME = "btcpay-tor-relay"

ONION_V3 = re.compile(r"^[a-z2-7]{56}\.onion$")
ONION_IN_VALUE = re.compile(r"[a-z2-7]{56}\.onion", re.I)

image = (
    modal.Image.debian_slim(python_version="3.12")
    .apt_install("tor", "curl")
    .pip_install("fastapi", "uvicorn")
)

app = modal.App(APP_NAME, image=image)


def _start_tor() -> None:
    """Start tor on loopback only, and wait until it can build circuits."""
    with open("/tmp/torrc", "w", encoding="utf-8") as f:
        f.write(
            "SocksPort 9050\n"
            "DataDirectory /tmp/tor-data\n"
            "AvoidDiskWrites 1\n"
            "Log notice file /tmp/tor.log\n"
        )
    tor = subprocess.Popen(["tor", "-f", "/tmp/torrc"])
    deadline = time.time() + 180
    while time.time() < deadline:
        try:
            socket.create_connection(("127.0.0.1", 9050), timeout=1).close()
            return
        except OSError:
            if tor.poll() is not None:
                raise RuntimeError("tor exited before opening its SOCKS port")
            time.sleep(1)
    raise RuntimeError("tor did not open 127.0.0.1:9050 within 180s")


def _socks_connect(host: str, port: int, timeout: float = 180.0) -> socket.socket:
    """Open a SOCKS5 tunnel, handing the hostname to Tor unresolved (socks5h).

    A `.onion` must never reach a resolver, so the target goes in an
    address-type-3 field: Tor resolves it inside the circuit.
    """
    s = socket.create_connection(("127.0.0.1", 9050), timeout=timeout)
    s.settimeout(timeout)
    s.sendall(b"\x05\x01\x00")
    if s.recv(2) != b"\x05\x00":
        s.close()
        raise RuntimeError("socks: auth method refused")
    name = host.encode()
    s.sendall(b"\x05\x01\x00\x03" + bytes([len(name)]) + name + port.to_bytes(2, "big"))
    reply = s.recv(4)
    if len(reply) < 4 or reply[0] != 0x05:
        s.close()
        raise RuntimeError("socks: bad reply")
    if reply[1] != 0x00:
        s.close()
        raise RuntimeError(f"socks: connect refused (code {reply[1]})")
    atyp = reply[3]
    if atyp == 0x01:
        s.recv(4 + 2)
    elif atyp == 0x04:
        s.recv(16 + 2)
    elif atyp == 0x03:
        n = s.recv(1)
        s.recv(n[0] + 2)
    return s


def _read_head(sock: socket.socket) -> tuple[int, list[tuple[str, str]], bytes]:
    """Read status line + headers, returning any body bytes already buffered."""
    buf = b""
    while b"\r\n\r\n" not in buf:
        chunk = sock.recv(65536)
        if not chunk:
            raise RuntimeError("upstream closed before headers")
        buf += chunk
        if len(buf) > 256 * 1024:
            raise RuntimeError("upstream header block too large")
    head, rest = buf.split(b"\r\n\r\n", 1)
    lines = head.decode("latin1").split("\r\n")
    m = re.match(r"HTTP/1\.[01] (\d{3})", lines[0] or "")
    if not m:
        raise RuntimeError("upstream sent a malformed status line")
    headers = []
    for line in lines[1:]:
        if ":" in line:
            k, v = line.split(":", 1)
            headers.append((k.strip(), v.strip()))
    return int(m.group(1)), headers, rest


def _read_body(sock: socket.socket, headers: list[tuple[str, str]], rest: bytes) -> bytes:
    """Read the whole body. BTCPay's API answers small JSON, so buffering is
    cheaper than teaching this hop chunked framing."""
    lower = {k.lower(): v for k, v in headers}
    if "chunked" in lower.get("transfer-encoding", "").lower():
        out = b""
        buf = rest
        while True:
            while b"\r\n" not in buf:
                buf += sock.recv(65536)
            size_line, buf = buf.split(b"\r\n", 1)
            size = int(size_line.split(b";")[0], 16)
            if size == 0:
                break
            while len(buf) < size + 2:
                buf += sock.recv(65536)
            out += buf[:size]
            buf = buf[size + 2:]
        return out
    length = int(lower.get("content-length") or 0)
    body = bytearray(rest)
    while len(body) < length:
        chunk = sock.recv(65536)
        if not chunk:
            break
        body += chunk
    return bytes(body[:length])


def _prewarm(host: str, port: int, budget_s: float = 150.0) -> None:
    """Build one circuit to the onion before the app starts serving.

    Tor's first circuit to a hidden service is the expensive one: descriptor
    fetch, introduction point, rendezvous. Measured through this app, a cold
    first request took 118 s and the same request afterwards 2 s. Doing it here
    moves that cost off the first purchase -- exactly when a shopper is waiting.

    Retry until `budget_s`: a single attempt often fails with SOCKS code 6
    ("host unreachable") while Tor is still fetching the descriptor, and giving
    up then just moves the cold cost back onto the first real request.
    """
    deadline = time.time() + budget_s
    attempt = 0
    while time.time() < deadline:
        attempt += 1
        try:
            sock = _socks_connect(host, port, timeout=min(60.0, deadline - time.time()))
        except Exception as e:  # noqa: BLE001 - a failed prewarm must not block serving
            print(f"prewarm: attempt {attempt} no circuit ({e})", flush=True)
            time.sleep(5)
            continue
        try:
            sock.sendall(
                f"GET /api/v1/health HTTP/1.1\r\nhost: {host}\r\nconnection: close\r\n\r\n".encode()
            )
            _read_head(sock)
            print(f"prewarm: circuit ready after {attempt} attempt(s)", flush=True)
            return
        except Exception as e:  # noqa: BLE001
            print(f"prewarm: attempt {attempt} request failed ({e})", flush=True)
            time.sleep(5)
        finally:
            sock.close()
    print("prewarm: no circuit within budget; serving anyway", flush=True)


# --- response filtering -----------------------------------------------------
#
# The store must sell only XMR through this rail. Whether other methods exist is
# a store setting the app cannot see, and BTCPay echoes them in more than one
# shape, so every response body is filtered here rather than trusted. The Node
# edition runs the same rule; tests/relay-conformance.test.ts holds them equal.

ALLOWED_PAYMENT_METHODS = frozenset({"XMR-CHAIN"})


def allowed_payment_method(method_id) -> bool:
    """True when an id names an allowed method (exact match, case-insensitive)."""
    return str(method_id or "").upper() in ALLOWED_PAYMENT_METHODS


def _disallowed_method(entry) -> bool:
    """An entry that names a payment method this rail may not expose.

    Only an entry that claims to BE a method is filtered. BTCPay reuses plural
    list keys for several shapes: `paymentMethods` holds methods, but a method's
    own `payments` holds individual transactions, and each of those has no
    `paymentMethodId`. Treating every array entry as a method deleted those
    transactions -- which is where `confirmations` lives, so the count the UI
    needs vanished before the app could read it.
    """
    if not isinstance(entry, dict):
        return False
    mid = entry.get("paymentMethodId")
    if not isinstance(mid, str):
        return False
    return not allowed_payment_method(mid)


def _walk_body(node) -> None:
    if isinstance(node, list):
        kept = [e for e in node if not _disallowed_method(e)]
        for item in kept:
            _walk_body(item)
        node[:] = kept
        return
    if not isinstance(node, dict):
        return
    for key in list(node.keys()):
        value = node[key]
        if key == "paymentMethods" and isinstance(value, list):
            kept = [e for e in value if not _disallowed_method(e)]
            for item in kept:
                _walk_body(item)
            node[key] = kept
            continue
        if key == "defaultPaymentMethod" and isinstance(value, str):
            if not allowed_payment_method(value):
                del node[key]
            continue
        if ONION_IN_VALUE.search(str(value if value is not None else "")):
            del node[key]
            continue
        if isinstance(value, (dict, list)):
            _walk_body(value)


def scrub_body(payload: bytes, content_type: str) -> bytes:
    """Apply the allow-list and the onion rule to a JSON body.

    Non-JSON and unparseable bodies are returned unchanged, so no path is ever
    corrupted by this.
    """
    if "json" not in (content_type or "").lower():
        return payload
    try:
        parsed = json.loads(payload)
    except Exception:  # noqa: BLE001 - an unparseable body is passed through
        return payload
    _walk_body(parsed)
    return json.dumps(parsed).encode()


HOP_BY_HOP = {"connection", "keep-alive", "transfer-encoding", "te", "trailer", "upgrade"}



class TunnelError(RuntimeError):
    """Transport failure to BTCPay, with a status the caller can return."""

    def __init__(self, message: str, status: int = 502) -> None:
        super().__init__(message)
        self.status = status


def _tunnel(method: str, target: str, headers: dict, body: bytes, host: str, port: int):
    """One request over a fresh SOCKS tunnel. Blocking; call from a thread.

    Raises `TunnelError` for anything about the hop, so the ASGI layer answers
    with a status and a reason instead of an opaque 500.
    """
    try:
        sock = _socks_connect(host, port)
    except Exception as e:
        raise TunnelError(f"could not open a Tor circuit: {e}") from e
    try:
        lines = [f"{method} {target} HTTP/1.1", f"host: {host}"]
        store_key = None
        for k, v in headers.items():
            lk = k.lower()
            if lk in HOP_BY_HOP or lk in ("host", "content-length", "accept-encoding"):
                continue
            if lk == "authorization":
                # The gateway's bearer, not BTCPay's. Re-added below if present.
                continue
            if lk == "x-btcpay-token":
                store_key = v
                continue
            lines.append(f"{k}: {v}")
        if store_key:
            lines.append(f"authorization: token {store_key}")
        if body:
            lines.append(f"content-length: {len(body)}")
        lines.append("connection: close")
        sock.sendall(("\r\n".join(lines) + "\r\n\r\n").encode("latin1") + body)
        status, resp_headers, rest = _read_head(sock)
        payload = _read_body(sock, resp_headers, rest)
        return status, resp_headers, payload
    except Exception as e:
        raise TunnelError(f"upstream request failed: {e}") from e
    finally:
        sock.close()


def _build_asgi(onion_url: str, relay_token: str):
    from fastapi import FastAPI, Request
    from fastapi.responses import JSONResponse, Response

    upstream = onion_url.split("//", 1)[1].rstrip("/")
    host, _, port_s = upstream.partition(":")
    port = int(port_s or 80)

    _start_tor()
    _prewarm(host, port)

    api = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

    @api.api_route("/{path:path}", methods=["GET", "POST", "PUT", "PATCH", "DELETE"])
    async def forward(path: str, request: Request) -> Response:
        # Credential first: an unauthenticated caller learns nothing about the
        # configuration, and nothing opens a socket before this check.
        if request.headers.get("x-relay-token") != relay_token:
            return Response("unauthorized\n", status_code=401, media_type="text/plain")
        if path == "healthz":
            return Response("ok\n", status_code=200, media_type="text/plain")
        if not path.startswith("api/"):
            return Response("not found\n", status_code=404, media_type="text/plain")
        if not ONION_V3.match(host):
            return Response(
                "relay misconfigured: ONION_URL must be a v3 onion\n",
                status_code=500,
                media_type="text/plain",
            )

        qs = request.url.query
        target = f"/{path}" + (f"?{qs}" if qs else "")
        body = await request.body()

        # The tunnel is blocking socket I/O. Run it in a worker thread: doing it
        # on the event loop starves Modal's health checks, and a starved
        # container is killed mid-request ("terminated by signal").
        from starlette.concurrency import run_in_threadpool

        try:
            status, headers, payload = await run_in_threadpool(
                _tunnel, request.method, target, dict(request.headers), body, host, port
            )
        except TunnelError as e:
            # The reason is safe to return: it names the transport, never the
            # onion (the host is not interpolated here).
            return Response(
                f"relay could not reach BTCPay: {e}\n",
                status_code=e.status,
                media_type="text/plain",
            )

        out = {}
        for k, v in headers:
            lk = k.lower()
            if lk in HOP_BY_HOP or lk == "content-length":
                continue
            # Never hand the hidden service's identity to the caller.
            if lk == "onion-location" or ONION_IN_VALUE.search(v):
                continue
            out[k] = v
        ctype = out.pop("content-type", None) or out.pop("Content-Type", None)
        return Response(
            scrub_body(payload, ctype or ""),
            status_code=status,
            headers=out,
            media_type=ctype,
        )

    return api


@app.function(
    cpu=0.5,
    memory=512,
    min_containers=1,
    max_containers=1,
    scaledown_window=300,
    timeout=3600,
    secrets=[modal.Secret.from_name("btcpay-tor-relay")],
)
@modal.concurrent(max_inputs=100)
@modal.asgi_app(requires_proxy_auth=True)
def relay():
    onion_url = os.environ["ONION_URL"]
    if not onion_url.startswith("http://"):
        raise RuntimeError("ONION_URL must be an http://<56-char>.onion URL")
    return _build_asgi(onion_url, os.environ["RELAY_TOKEN"])
