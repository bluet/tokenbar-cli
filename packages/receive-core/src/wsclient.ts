// wsclient.ts — a minimal outbound WebSocket client (RFC 6455) on node:http / node:https.
//
// Why not the global WebSocket: the stream needs `Authorization: Bearer <jwt>` on the handshake
// (llms.txt), the browser WebSocket API has no header option, and the plugin must run on the Node 22
// in the VMs (no Bun) without a third-party `ws` dependency. This client does exactly what the stream
// needs: dial with headers, text frames in and out (client frames masked), ping → pong, close
// handshake, a message size bound. It never listens on a port (connector.md 7).

import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { Duplex } from "node:stream";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
/**
 * Largest inbound WebSocket message accepted. A message frame carries at most a 64 KiB body (up to 384 KiB once JSON
 * escapes it), the sender's metadata (at most 4096 bytes as JSON), a 32-character inbound_tag and its other members:
 * under 400 KiB in all (envelope-cap.test.ts measures it), so 4 MiB is ample.
 */
export const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
const HANDSHAKE_TIMEOUT_MS = 15_000;

/**
 * A dialed stream. Messages and the close that arrive before their handler is assigned are held and
 * delivered in wire order once it is (frames often share a TCP read with the 101 response).
 */
export interface StreamSocket {
  onMessage: (text: string) => void;
  onClose: (code: number) => void;
  send(text: string): void;
  close(code?: number, reason?: string): void;
}

export interface DialError extends Error {
  status?: number;
}

function dialError(message: string, status?: number): DialError {
  const e = new Error(message) as DialError;
  if (status !== undefined) e.status = status;
  return e;
}

/** Open a WebSocket to `url` (ws:// or wss://) with extra handshake headers. */
export function dialStream(url: string, headers: Record<string, string>): Promise<StreamSocket> {
  const u = new URL(url);
  const secure = u.protocol === "wss:";
  if (!secure && u.protocol !== "ws:") return Promise.reject(dialError(`unsupported stream scheme ${u.protocol}`));
  const key = randomBytes(16).toString("base64");
  const expected = createHash("sha1").update(key + GUID).digest("base64");
  const mod = secure ? https : http;
  return new Promise<StreamSocket>((resolve, reject) => {
    const req = mod.request({
      protocol: secure ? "https:" : "http:",
      hostname: u.hostname.replace(/^\[|\]$/g, ""),
      port: u.port || (secure ? 443 : 80),
      path: `${u.pathname}${u.search}`,
      method: "GET",
      headers: {
        ...headers,
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": key,
      },
      timeout: HANDSHAKE_TIMEOUT_MS,
    });
    req.on("timeout", () => req.destroy(dialError("stream handshake timed out")));
    req.on("error", (err) => reject(dialError(err.message)));
    req.on("response", (res) => {
      res.resume();
      reject(dialError(`stream handshake answered HTTP ${res.statusCode}`, res.statusCode));
    });
    req.on("upgrade", (res, socket, head) => {
      if (res.headers["sec-websocket-accept"] !== expected) {
        socket.destroy();
        reject(dialError("stream handshake returned a wrong Sec-WebSocket-Accept"));
        return;
      }
      resolve(new Socket(socket, head));
    });
    req.end();
  });
}

type SocketEvent = { readonly text: string } | { readonly code: number };
const noop = (): void => undefined;

class Socket implements StreamSocket {
  #onMessage: ((text: string) => void) | null = null;
  #onClose: ((code: number) => void) | null = null;
  // Events not yet handed to a handler, in wire order. The server sends hello, gaps, replay and drained
  // right after the 101, so the first frames can be parsed before the consumer has assigned onMessage
  // (it does so only after `await dialStream(...)`). Dropping them would stall or lose delivery.
  readonly #pending: SocketEvent[] = [];
  #flushQueued = false;
  #flushing = false;
  readonly #sock: Duplex;
  #buf: Buffer = Buffer.alloc(0);
  #fragments: Buffer[] = [];
  #fragmentBytes = 0;
  #closeCode: number | null = null;
  #closeSent = false;
  #closedFired = false;

  constructor(sock: Duplex, head: Buffer) {
    this.#sock = sock;
    sock.on("data", (d: Buffer) => this.#onData(d));
    sock.on("close", () => this.#fireClose());
    sock.on("error", () => sock.destroy());
    sock.on("end", () => sock.end());
    // Frames that arrived together with the 101 response: parsed now, held in #pending until handled.
    if (head.length > 0) this.#onData(head);
  }

  get onMessage(): (text: string) => void {
    return this.#onMessage ?? noop;
  }

  set onMessage(fn: (text: string) => void) {
    this.#onMessage = fn;
    this.#scheduleFlush();
  }

  get onClose(): (code: number) => void {
    return this.#onClose ?? noop;
  }

  set onClose(fn: (code: number) => void) {
    this.#onClose = fn;
    this.#scheduleFlush();
  }

  /** Queue an event and deliver it now unless earlier events are still waiting for a handler. */
  #emit(e: SocketEvent): void {
    this.#pending.push(e);
    if (!this.#flushQueued) this.#flush();
  }

  /** Assigning a handler delivers what it was missing on the next microtask, so both can be set first. */
  #scheduleFlush(): void {
    if (this.#flushQueued || this.#pending.length === 0) return;
    this.#flushQueued = true;
    queueMicrotask(() => {
      this.#flushQueued = false;
      this.#flush();
    });
  }

  /** Deliver pending events in order; stop at the first one whose handler is not assigned yet. */
  #flush(): void {
    if (this.#flushing) return; // a handler re-entered: the running loop delivers the rest in order
    this.#flushing = true;
    try {
      while (this.#pending.length > 0) {
        const e = this.#pending[0]!;
        if ("text" in e) {
          const fn = this.#onMessage;
          if (fn === null) return;
          this.#pending.shift();
          fn(e.text);
        } else {
          const fn = this.#onClose;
          if (fn === null) return;
          this.#pending.shift();
          fn(e.code);
        }
      }
    } finally {
      this.#flushing = false;
    }
  }

  send(text: string): void {
    this.#sendFrame(0x1, Buffer.from(text, "utf8"));
  }

  close(code = 1000, reason = ""): void {
    if (this.#closeSent) return;
    const r = Buffer.from(reason.slice(0, 120), "utf8");
    const payload = Buffer.alloc(2 + r.length);
    payload.writeUInt16BE(code, 0);
    r.copy(payload, 2);
    this.#sendFrame(0x8, payload);
    this.#closeSent = true;
    if (this.#closeCode === null) this.#closeCode = code;
    // Give the peer a moment to answer, then drop the TCP connection either way.
    setTimeout(() => this.#sock.destroy(), 1_000).unref?.();
  }

  #fireClose(): void {
    if (this.#closedFired) return;
    this.#closedFired = true;
    this.#emit({ code: this.#closeCode ?? 1006 });
  }

  #sendFrame(opcode: number, payload: Buffer): void {
    if (this.#sock.destroyed || (this.#closeSent && opcode !== 0x8)) return;
    const mask = randomBytes(4);
    const len = payload.length;
    let header: Buffer;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[1] = 0x80 | len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    header[0] = 0x80 | opcode;
    const masked = Buffer.alloc(len);
    for (let i = 0; i < len; i += 1) masked[i] = payload[i]! ^ mask[i & 3]!;
    this.#sock.write(Buffer.concat([header, mask, masked]));
  }

  #onData(chunk: Buffer): void {
    this.#buf = this.#buf.length === 0 ? chunk : Buffer.concat([this.#buf, chunk]);
    for (;;) {
      const b = this.#buf;
      if (b.length < 2) return;
      const fin = (b[0]! & 0x80) !== 0;
      const opcode = b[0]! & 0x0f;
      const masked = (b[1]! & 0x80) !== 0;
      let len = b[1]! & 0x7f;
      let off = 2;
      if (len === 126) {
        if (b.length < 4) return;
        len = b.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (b.length < 10) return;
        const big = b.readBigUInt64BE(2);
        if (big > BigInt(MAX_MESSAGE_BYTES)) return this.#fail(1009);
        len = Number(big);
        off = 10;
      }
      if (len > MAX_MESSAGE_BYTES) return this.#fail(1009);
      const maskOff = off;
      if (masked) off += 4;
      if (b.length < off + len) return;
      let payload = b.subarray(off, off + len);
      if (masked) {
        const m = b.subarray(maskOff, maskOff + 4);
        const out = Buffer.alloc(len);
        for (let i = 0; i < len; i += 1) out[i] = payload[i]! ^ m[i & 3]!;
        payload = out;
      }
      this.#buf = b.subarray(off + len);
      this.#onFrame(fin, opcode, Buffer.from(payload));
    }
  }

  #onFrame(fin: boolean, opcode: number, payload: Buffer): void {
    switch (opcode) {
      case 0x0: // continuation
      case 0x1: // text
      case 0x2: {
        // binary (not used by Tokenbar; reassembled and decoded the same way)
        this.#fragments.push(payload);
        this.#fragmentBytes += payload.length;
        if (this.#fragmentBytes > MAX_MESSAGE_BYTES) return this.#fail(1009);
        if (!fin) return;
        const whole = Buffer.concat(this.#fragments);
        this.#fragments = [];
        this.#fragmentBytes = 0;
        this.#emit({ text: whole.toString("utf8") });
        return;
      }
      case 0x8: {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        if (this.#closeCode === null) this.#closeCode = code;
        if (!this.#closeSent) {
          const echo = Buffer.alloc(2);
          echo.writeUInt16BE(code === 1005 ? 1000 : code, 0);
          this.#sendFrame(0x8, echo);
          this.#closeSent = true;
        }
        this.#sock.end();
        return;
      }
      case 0x9:
        this.#sendFrame(0xa, payload);
        return;
      default:
        return; // pong / reserved: ignore
    }
  }

  #fail(code: number): void {
    this.close(code, "protocol");
    this.#sock.destroy();
  }
}
