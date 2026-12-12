// wsclient.test.ts — the stream client holds early events until the receive loop attaches.
//
// A server sends hello, gaps, the first replayed messages and drained within milliseconds of the 101
// (communication-layer §11), so they often arrive in the same TCP read as the handshake. ReceiveLoop
// assigns onClose/onMessage only after `await dialStream(...)` resolves; anything parsed before that must
// be queued and delivered in wire order, not dropped (D45 contiguous ACK, D47 notices are not replayed).
// The server here is raw TCP so the test controls exactly which bytes share a write with the 101.
import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import net from "node:net";
import { dialStream } from "../wsclient.ts";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** An unmasked server text frame (payload under 126 bytes). */
function textFrame(s: string): Buffer {
  const p = Buffer.from(s);
  return Buffer.concat([Buffer.from([0x81, p.length]), p]);
}

function closeFrame(code: number): Buffer {
  const p = Buffer.alloc(2);
  p.writeUInt16BE(code, 0);
  return Buffer.concat([Buffer.from([0x88, 2]), p]);
}

const servers: net.Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

/** A server that answers the handshake with 101 + `withHandshake` in ONE write and hands back the connection. */
async function rawServer(withHandshake: Buffer): Promise<{ url: string; conn: Promise<net.Socket> }> {
  let gotConn!: (c: net.Socket) => void;
  const conn = new Promise<net.Socket>((r) => (gotConn = r));
  const srv = net.createServer((c) =>
    c.once("data", (d) => {
      const key = /Sec-WebSocket-Key: (.+)\r\n/i.exec(d.toString())![1]!.trim();
      const accept = createHash("sha1").update(key + GUID).digest("base64");
      const head = `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`;
      c.write(Buffer.concat([Buffer.from(head), withHandshake]));
      gotConn(c);
    }),
  );
  servers.push(srv);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return { url: `ws://127.0.0.1:${(srv.address() as net.AddressInfo).port}/messages/stream`, conn };
}

const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));

describe("dialStream: events before the consumer attaches", () => {
  it("delivers frames that arrived with the 101 to a handler assigned after dial resolves, in order", async () => {
    const s = await rawServer(Buffer.concat([textFrame('{"type":"hello"}'), textFrame('{"type":"notice"}')]));
    const sock = await dialStream(s.url, {});
    await settle(); // the head is long parsed by now
    const got: string[] = [];
    sock.onMessage = (t) => got.push(t); // what ReceiveLoop does after `await dial(...)`
    await settle();
    expect(got).toEqual(['{"type":"hello"}', '{"type":"notice"}']);
    sock.close();
  });

  it("delivers queued frames first, then live ones, each exactly once", async () => {
    const s = await rawServer(textFrame('{"type":"hello"}'));
    const sock = await dialStream(s.url, {});
    const got: string[] = [];
    sock.onMessage = (t) => got.push(t);
    const c = await s.conn;
    c.write(textFrame('{"type":"drained"}'));
    await settle();
    c.write(textFrame('{"type":"notice"}'));
    await settle();
    expect(got).toEqual(['{"type":"hello"}', '{"type":"drained"}', '{"type":"notice"}']);
    sock.close();
  });

  it("reports a close that happened before onClose was assigned", async () => {
    const s = await rawServer(closeFrame(4000));
    const sock = await dialStream(s.url, {});
    (await s.conn).end();
    await settle(); // the TCP connection is gone before anyone listens
    const codes: number[] = [];
    sock.onClose = (code) => codes.push(code);
    await settle();
    expect(codes).toEqual([4000]);
  });

  it("delivers the messages that preceded a close before reporting the close", async () => {
    const s = await rawServer(Buffer.concat([textFrame('{"type":"hello"}'), closeFrame(4000)]));
    const sock = await dialStream(s.url, {});
    (await s.conn).end();
    await settle();
    const events: string[] = [];
    sock.onClose = (code) => events.push(`close ${code}`);
    sock.onMessage = (t) => events.push(t);
    await settle();
    expect(events).toEqual(['{"type":"hello"}', "close 4000"]);
  });
});
