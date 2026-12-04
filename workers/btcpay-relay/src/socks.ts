/**
 * SOCKS5 client and request forwarding for the Worker relay.
 *
 * `connect()` gives a raw TCP socket. Node's http client is unavailable in the
 * Worker runtime, so this module speaks SOCKS5 itself, then writes an HTTP/1.1
 * request over the tunnel and parses the response just enough to stream it
 * back: status line, headers, body.
 *
 * Keep-alive is not offered. Each request opens one tunnel and closes it, which
 * matches BTCPay's per-call usage and keeps the code small.
 */

export interface ConnectFn {
  (address: { hostname: string; port: number }): SocketLike;
}

interface SocketLike {
  readonly opened: Promise<unknown>;
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  close(): void;
}

export interface ProxyArgs {
  request: Request;
  connect: ConnectFn;
  socksHost: string;
  socksPort: number;
  targetHost: string;
  targetPort: number;
  path: string;
}

class SocksError extends Error {}

function closeQuietly(socket: SocketLike): void {
  try {
    socket.close();
  } catch {
    // already closed
  }
}

/**
 * A reader over the tunnel that can hand out exact byte counts and keep any
 * surplus. The SOCKS reply and the HTTP response share a socket, so leftover
 * bytes from one belong to the other. One instance per tunnel: no module state.
 */
class TunnelReader {
  private pending: Uint8Array = new Uint8Array(0);

  constructor(private readonly reader: ReadableStreamDefaultReader<Uint8Array>) {}

  /** Bytes already read past the handshake or the header block. */
  prepend(bytes: Uint8Array): void {
    if (!bytes.length) return;
    const merged = new Uint8Array(bytes.length + this.pending.length);
    merged.set(bytes, 0);
    merged.set(this.pending, bytes.length);
    this.pending = merged;
  }

  async readExactly(n: number): Promise<Uint8Array<ArrayBuffer>> {
    const out = new Uint8Array(n);
    let filled = 0;
    if (this.pending.length) {
      const take = Math.min(this.pending.length, n);
      out.set(this.pending.subarray(0, take), 0);
      filled = take;
      this.pending = this.pending.subarray(take);
    }
    while (filled < n) {
      const { done, value } = await this.reader.read();
      if (done) throw new SocksError("socks: connection closed during handshake");
      const take = Math.min(value.length, n - filled);
      out.set(value.subarray(0, take), filled);
      filled += take;
      if (take < value.length) this.pending = value.subarray(take);
    }
    return out;
  }

  /** Consume up to the header terminator, keeping the body that follows it. */
  async readHead(limit = 64 * 1024): Promise<{ head: string; rest: Uint8Array<ArrayBuffer> }> {
    const decoder = new TextDecoder();
    let text = "";
    for (;;) {
      const end = text.indexOf("\r\n\r\n");
      if (end !== -1) {
        const head = text.slice(0, end);
        const after = new TextEncoder().encode(text.slice(end + 4));
        const rest = new Uint8Array(this.pending.length + after.length);
        rest.set(after, 0);
        rest.set(this.pending, after.length);
        this.pending = new Uint8Array(0);
        return { head, rest };
      }
      if (text.length > limit) throw new SocksError("relay: response head too large");
      const { done, value } = await this.reader.read();
      if (done) throw new SocksError("relay: connection closed before a response");
      text += decoder.decode(value, { stream: true });
    }
  }

  /** Read one CRLF-terminated line, or null at end of stream. */
  async readLine(): Promise<string | null> {
    const decoder = new TextDecoder();
    let text = decoder.decode(this.pending, { stream: true });
    this.pending = new Uint8Array(0);
    for (;;) {
      const idx = text.indexOf("\r\n");
      if (idx !== -1) {
        const line = text.slice(0, idx);
        // Keep everything after the terminator: it is the next line or the
        // chunk data. Dropping it truncates the body.
        this.pending = new TextEncoder().encode(text.slice(idx + 2));
        return line;
      }
      const { done, value } = await this.reader.read();
      if (done) {
        if (text.length) {
          this.pending = new TextEncoder().encode(text);
          return text;
        }
        return null;
      }
      text += decoder.decode(value, { stream: true });
      if (text.length > 64 * 1024) throw new SocksError("relay: line too long");
    }
  }

  async read(): Promise<ReadableStreamReadResult<Uint8Array>> {
    if (this.pending.length) {
      const value = this.pending;
      this.pending = new Uint8Array(0);
      return { done: false, value };
    }
    return this.reader.read();
  }
}

/**
 * Open a SOCKS5 tunnel and hand the target hostname to Tor unresolved. `socks5h`
 * semantics matter: a `.onion` name must never reach a public resolver.
 */
async function openTunnel(args: ProxyArgs): Promise<{
  socket: SocketLike;
  reader: TunnelReader;
  writer: WritableStreamDefaultWriter<Uint8Array>;
}> {
  const socket = args.connect({ hostname: args.socksHost, port: args.socksPort });
  await socket.opened;

  const reader = new TunnelReader(socket.readable.getReader());
  const writer = socket.writable.getWriter();

  // Greeting: version 5, one method, no auth.
  await writer.write(new Uint8Array([0x05, 0x01, 0x00]));
  const greeting = await reader.readExactly(2);
  if (greeting[0] !== 0x05) throw new SocksError("socks: bad version");
  if (greeting[1] !== 0x00) throw new SocksError("socks: proxy requires auth");

  // CONNECT with an address-type-3 (domain) target.
  const host = new TextEncoder().encode(args.targetHost);
  if (host.length > 255) throw new SocksError("socks: hostname too long");
  await writer.write(
    new Uint8Array([
      0x05,
      0x01,
      0x00,
      0x03,
      host.length,
      ...host,
      (args.targetPort >> 8) & 0xff,
      args.targetPort & 0xff,
    ]),
  );

  const head = await reader.readExactly(4);
  if (head[0] !== 0x05) throw new SocksError("socks: bad version in reply");
  if (head[1] !== 0x00) {
    throw new SocksError(`socks: connect refused (code ${head[1]})`);
  }
  // Skip the bound address and port.
  const atyp = head[3];
  const addrLen = atyp === 0x01 ? 4 : atyp === 0x04 ? 16 : 0;
  if (atyp === 0x03) {
    const [len] = await reader.readExactly(1);
    await reader.readExactly(len ?? 0);
  } else if (addrLen) {
    await reader.readExactly(addrLen);
  } else {
    throw new SocksError("socks: unknown address type in reply");
  }
  await reader.readExactly(2);

  return { socket, reader, writer };
}

/**
 * Headers a proxy must not forward. `connection` and `transfer-encoding`
 * describe one hop's framing; relaying them makes the next hop see two
 * conflicting body lengths, which Node answers with 400 and no body.
 */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** A v3 onion name embedded in any header value. */
const ONION_IN_VALUE = /[a-z2-7]{56}\.onion/i;

/**
 * True when a response header would name the hidden service. BTCPay sets
 * `Onion-Location` (its own onion) on proxied responses, and a redirect's
 * `Location` can carry the same name; either would hand the server's identity
 * to the caller. The Node edition exports the same predicate, and
 * tests/relay-conformance.test.ts runs one table against both.
 */
export function leaksOnion(name: string, value: string): boolean {
  return name.toLowerCase() === "onion-location" || ONION_IN_VALUE.test(value);
}

/** Serialise a fetch Request as an HTTP/1.1 message for the tunnel. */
async function writeRequest(
  args: ProxyArgs,
  writer: WritableStreamDefaultWriter<Uint8Array>,
): Promise<void> {
  const headers = new Headers();
  args.request.headers.forEach((value, key) => {
    if (!HOP_BY_HOP.has(key.toLowerCase())) headers.set(key, value);
  });
  headers.set("host", args.targetHost);
  // One hop, one connection: the tunnel closes after the body.
  headers.set("connection", "close");
  headers.delete("accept-encoding");

  // A body needs a length: `transfer-encoding` was stripped above as a hop
  // header, so without content-length the next hop sees no framing and reads an
  // empty request. Buffer when the caller did not supply one.
  const body = args.request.body;
  let payload: Uint8Array | null = null;
  if (body) {
    const reader = body.getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      total += value.length;
    }
    payload = new Uint8Array(total);
    let at = 0;
    for (const part of parts) {
      payload.set(part, at);
      at += part.length;
    }
    if (!headers.has("content-length")) headers.set("content-length", String(total));
  }

  const lines = [`${args.request.method} ${args.path} HTTP/1.1`];
  headers.forEach((value, key) => lines.push(`${key}: ${value}`));
  const head = new TextEncoder().encode(lines.join("\r\n") + "\r\n\r\n");
  await writer.write(head);
  if (payload?.length) await writer.write(payload);
}

/**
 * Decode an HTTP chunked body. The framing header is stripped on the way back
 * to the caller, so the bytes must be de-framed here or the caller receives
 * chunk sizes as payload.
 */
class ChunkedDecoder {
  private done = false;

  constructor(private readonly reader: TunnelReader) {}

  async next(): Promise<Uint8Array | null> {
    if (this.done) return null;
    // Chunk size line, hex, then CRLF.
    const sizeLine = await this.reader.readLine();
    if (sizeLine === null) {
      this.done = true;
      return null;
    }
    const size = parseInt(sizeLine.split(";")[0] ?? "0", 16);
    if (!Number.isFinite(size) || size < 0) throw new SocksError("relay: bad chunk size");
    if (size === 0) {
      // Trailer section, terminated by an empty line.
      for (;;) {
        const line = await this.reader.readLine();
        if (line === null || line === "") break;
      }
      this.done = true;
      return null;
    }
    const data = await this.reader.readExactly(size);
    await this.reader.readExactly(2); // trailing CRLF
    return data;
  }
}

/**
 * Parse the status line and headers from the tunnel, leaving the body in the
 * reader. Returns the pieces the caller streams back.
 */
async function readResponseHead(
  reader: TunnelReader,
): Promise<{ status: number; headers: Headers; rest: Uint8Array }> {
  const { head, rest } = await reader.readHead();
  const [statusLine, ...headerLines] = head.split("\r\n");
  const match = /^HTTP\/1\.[01] (\d{3})/.exec(statusLine ?? "");
  if (!match) throw new SocksError("relay: malformed status line");
  const headers = new Headers();
  for (const line of headerLines) {
    const i = line.indexOf(":");
    if (i === -1) continue;
    headers.append(line.slice(0, i).trim(), line.slice(i + 1).trim());
  }
  return { status: Number(match[1]), headers, rest };
}

/**
 * Forward one request through the tunnel and stream the response back.
 * The tunnel is closed when the body ends, on error, or when the caller
 * disconnects.
 */
export async function proxyRequest(args: ProxyArgs): Promise<Response> {
  let tunnel: Awaited<ReturnType<typeof openTunnel>>;
  try {
    tunnel = await openTunnel(args);
  } catch (e) {
    return new Response(`relay could not reach Tor: ${(e as Error).message}\n`, { status: 502 });
  }

  const { socket, reader, writer } = tunnel;
  try {
    await writeRequest(args, writer);
    const { status, headers, rest } = await readResponseHead(reader);

    // Frame the body by content-length when upstream sent one. Without this the
    // stream would wait for a socket close, and an upstream that keeps the
    // connection open would hang the caller. Chunked or close-delimited bodies
    // stream until the tunnel ends.
    // content-length was captured before the framing headers were dropped below.
    const declared = Number(headers.get("content-length") ?? NaN);
    let remaining = Number.isFinite(declared) && declared >= 0 ? declared : null;
    const chunked = /chunked/i.test(headers.get("transfer-encoding") ?? "");
    const chunks = chunked ? new ChunkedDecoder(reader) : null;

    // `rest` holds the body bytes that arrived with the headers. Hand them to
    // the stream once, in start(), and never prepend them to the reader too: a
    // double count closes the stream early and truncates the body.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        if (!rest.length) return;
        if (chunks) {
          // Chunked framing is parsed by the reader; the initial bytes are part
          // of it, so hand them back rather than emitting them raw.
          reader.prepend(rest);
          return;
        }
        if (remaining !== null) {
          const take = Math.min(rest.length, remaining);
          controller.enqueue(rest.subarray(0, take));
          remaining -= take;
          if (remaining <= 0) {
            controller.close();
            closeQuietly(socket);
          }
          return;
        }
        controller.enqueue(rest);
      },
      async pull(controller) {
        if (remaining !== null && remaining <= 0) {
          controller.close();
          closeQuietly(socket);
          return;
        }
        if (chunks) {
          const value = await chunks.next();
          if (value === null) {
            controller.close();
            closeQuietly(socket);
            return;
          }
          controller.enqueue(value);
          return;
        }
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          closeQuietly(socket);
          return;
        }
        if (remaining === null) {
          controller.enqueue(value);
          return;
        }
        const take = Math.min(value.length, remaining);
        if (take > 0) controller.enqueue(value.subarray(0, take));
        remaining -= take;
        if (remaining <= 0) {
          controller.close();
          closeQuietly(socket);
        }
      },
      cancel() {
        closeQuietly(socket);
      },
    });

    // The tunnel's framing describes the hop to BTCPay, not the hop back to the
    // caller. Keep `content-length` so the runtime frames this response exactly
    // and stops waiting for a close signal, and drop the rest.
    const responseHeaders = new Headers();
    headers.forEach((value, key) => {
      const k = key.toLowerCase();
      if (k === "connection" || k === "transfer-encoding" || k === "keep-alive") return;
      // Never hand the hidden service's identity to the caller (see leaksOnion).
      if (leaksOnion(key, value)) return;
      responseHeaders.set(key, value);
    });
    return new Response(stream, { status, headers: responseHeaders });
  } catch (e) {
    closeQuietly(socket);
    return new Response(`relay upstream failed: ${(e as Error).message}\n`, { status: 502 });
  }
}
