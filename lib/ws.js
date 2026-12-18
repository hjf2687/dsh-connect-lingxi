/**
 * 极简、零依赖的 WebSocket 客户端（RFC 6455，仅客户端侧）。
 *
 * 为什么不用 `ws`：DSH 插件的依赖只能来自宿主安装（peerDependencies），
 * 而 `ws` 不在宿主的 peer 集里。装一个普通依赖会在离线环境里变成 pnpm 拉包失败。
 * 灵犀的 completions 通道是 WebSocket，且**必须带 Cookie 头**才能鉴权——而 Node 自带的
 * 全局 WebSocket（undici）不允许自定义请求头。所以这里手写一个只够用的客户端：
 * 握手（含任意头）+ 文本帧收发 + ping/pong + close。够跑通 completions，别的一概不管。
 *
 * @module dsh-connect-lingxi/ws
 */

import net from "node:net";
import tls from "node:tls";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";

/**
 * 建立一个 WebSocket。
 *
 * @param {string} url wss:// 或 ws:// 地址
 * @param {{ headers?: Record<string,string>, timeoutMs?: number }} [opts]
 * @returns {{ send(s:string):void, close():void, on(ev:string,fn:Function):void, off(ev:string,fn:Function):void, once(ev:string,fn:Function):void }}
 */
export function connectWs(url, opts = {}) {
  const u = new URL(url);
  const secure = u.protocol === "wss:";
  const host = u.hostname;
  const port = Number(u.port) || (secure ? 443 : 80);
  const emitter = new EventEmitter();

  const key = crypto.randomBytes(16).toString("base64");
  const headers = {
    Host: u.host,
    Upgrade: "websocket",
    Connection: "Upgrade",
    "Sec-WebSocket-Key": key,
    "Sec-WebSocket-Version": "13",
    ...(opts.headers || {}),
  };
  const request =
    `GET ${u.pathname}${u.search} HTTP/1.1\r\n` +
    Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join("\r\n") +
    "\r\n\r\n";

  const sock = secure
    ? tls.connect({ host, port, servername: host })
    : net.connect({ host, port });

  let buffer = Buffer.alloc(0);
  let handshook = false;
  let closed = false;
  let fragment = null; // { opcode, chunks: Buffer[] }

  const timeoutMs = Number(opts.timeoutMs) || 20000;
  const handshakeTimer = setTimeout(() => {
    if (!handshook) {
      closed = true;
      try { sock.destroy(); } catch {}
      emitter.emit("error", new Error("ws: handshake timeout"));
    }
  }, timeoutMs);
  handshakeTimer.unref?.();

  function fail(err) {
    if (closed) return;
    closed = true;
    clearTimeout(handshakeTimer);
    try { sock.destroy(); } catch {}
    emitter.emit("error", err);
  }

  function handleFrame(opcode, fin, payload) {
    if (opcode === 0x8) {
      closed = true;
      try { sock.end(); } catch {}
      emitter.emit("close", 1000);
      return;
    }
    if (opcode === 0x9) { sendFrame(0xa, payload); return; } // ping -> pong
    if (opcode === 0xa) return; // pong
    if (opcode === 0x1 || opcode === 0x2) {
      fragment = { opcode, chunks: [payload], fin };
    } else if (opcode === 0x0 && fragment) {
      fragment.chunks.push(payload);
      fragment.fin = fin;
    } else {
      return;
    }
    if (fragment && fragment.fin) {
      const full = Buffer.concat(fragment.chunks);
      const op = fragment.opcode;
      fragment = null;
      if (op === 0x1) emitter.emit("message", full.toString("utf8"));
    }
  }

  function parseFrames() {
    while (buffer.length >= 2) {
      const b0 = buffer[0];
      const b1 = buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buffer.length < 4) return;
        len = buffer.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buffer.length < 10) return;
        len = Number(buffer.readBigUInt64BE(2));
        off = 10;
      }
      let mask = null;
      if (masked) {
        if (buffer.length < off + 4) return;
        mask = buffer.slice(off, off + 4);
        off += 4;
      }
      if (buffer.length < off + len) return;
      const payload = buffer.slice(off, off + len);
      buffer = buffer.slice(off + len);
      if (mask) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      }
      handleFrame(opcode, fin, payload);
      if (closed) return;
    }
  }

  function sendFrame(opcode, payload) {
    if (closed) return;
    const mask = crypto.randomBytes(4);
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, 0x80 | len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    const body = Buffer.alloc(len);
    for (let i = 0; i < len; i++) body[i] = payload[i] ^ mask[i % 4];
    try { sock.write(Buffer.concat([header, mask, body])); } catch (e) { fail(e); }
  }

  const onConnect = () => { try { sock.write(request); } catch (e) { fail(e); } };
  if (secure) sock.on("secureConnect", onConnect);
  else sock.on("connect", onConnect);

  sock.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    if (!handshook) {
      const idx = buffer.indexOf("\r\n\r\n");
      if (idx === -1) return;
      const head = buffer.slice(0, idx).toString("latin1");
      buffer = buffer.slice(idx + 4);
      if (!/^HTTP\/1\.1 101/.test(head)) {
        return fail(new Error("ws: handshake rejected: " + head.split("\r\n")[0]));
      }
      handshook = true;
      clearTimeout(handshakeTimer);
      emitter.emit("open");
    }
    parseFrames();
  });

  sock.on("error", (e) => fail(e));
  sock.on("close", () => {
    if (!closed) {
      closed = true;
      clearTimeout(handshakeTimer);
      emitter.emit("close", 1006);
    }
  });

  return {
    send(text) { sendFrame(0x1, Buffer.from(String(text), "utf8")); },
    close() {
      if (closed) return;
      try { sendFrame(0x8, Buffer.alloc(0)); } catch {}
      closed = true;
      clearTimeout(handshakeTimer);
      try { sock.end(); } catch {}
    },
    on(ev, fn) { emitter.on(ev, fn); },
    off(ev, fn) { emitter.off(ev, fn); },
    once(ev, fn) { emitter.once(ev, fn); },
  };
}
