// Standalone StreamVoice client: WAV in, WAV + transcript out. Token is read from 9router and never printed.
const http2 = require("http2"), fs = require("fs"), crypto = require("crypto"), os = require("os");
const { DatabaseSync } = require("node:sqlite");
// Usage: node scripts/antigravity-voice.js <16kHz mono s16 wav> [out.wav]
const [, , inWav = "in.wav", outWav = "out.wav"] = process.argv;

const db = new DatabaseSync(`${os.homedir()}/.9router/db/data.sqlite`, { readOnly: true });
const row = db.prepare("select data from providerConnections where provider='antigravity' and isActive=1 order by priority limit 1").get();
const cred = JSON.parse(row.data);
if (new Date(cred.expiresAt) <= new Date()) throw new Error("access token expired; let 9router refresh it first");

const varint = (n) => { const o = []; let v = BigInt(n); do { let b = Number(v & 127n); v >>= 7n; o.push(v ? b | 128 : b); } while (v); return Buffer.from(o); };
const num = (f, v) => Buffer.concat([varint(f * 8), varint(v)]);
const len = (f, v) => { const b = Buffer.from(v); return Buffer.concat([varint(f * 8 + 2), varint(b.length), b]); };
const frame = (m) => { const h = Buffer.alloc(5); h.writeUInt32BE(m.length, 1); return Buffer.concat([h, m]); };
const client = (inner) => frame(len(1, inner)); // StreamVoiceRequest.message
function parse(buf) {
  const out = {}; let i = 0;
  const v = () => { let r = 0n, s = 0n, c; do { c = buf[i++]; r |= BigInt(c & 127) << s; s += 7n; } while (c & 128); return Number(r); };
  while (i < buf.length) {
    const k = v(), f = Math.floor(k / 8), w = k & 7;
    let x; if (w === 0) x = v(); else if (w === 2) { const n = v(); x = buf.subarray(i, i + n); i += n; } else if (w === 1) { i += 8; continue; } else { i += 4; continue; }
    (out[f] ||= []).push(x);
  }
  return out;
}
const str = (m, f) => m[f]?.[0]?.toString("utf8") ?? "";

const pcm = fs.readFileSync(inWav);
const mic = pcm.subarray(pcm.indexOf("data") + 8);
const cascadeId = crypto.randomUUID();
const audio = []; let timingMs = 0, got = 0, lastReply = 0;

const session = http2.connect("https://aicode.googleapis.com");
session.on("error", (e) => { console.log("connect error", e.message); process.exit(1); });
const stream = session.request({
  ":method": "POST", ":path": "/google.gca.aicode.v1alpha.JetskiRemoteAgentProxyService/StreamVoice",
  "content-type": "application/grpc", te: "trailers", authorization: `Bearer ${cred.accessToken}`,
  "user-agent": "antigravity/hub/2.43.0 (aidev_client; os_type=darwin; arch=arm64) grpc-go/1.87.0",
});
const status = (h) => { if (h["grpc-status"] !== undefined) console.log("grpc-status", h["grpc-status"], decodeURIComponent(h["grpc-message"] || "")); };
stream.on("response", (h) => { console.log("http", h[":status"]); status(h); });
stream.on("trailers", status);

let pending = Buffer.alloc(0), timer, seq = 0, off = 0, silence = 0;
stream.on("data", (d) => {
  pending = Buffer.concat([pending, d]);
  while (pending.length >= 5 && pending.length >= 5 + pending.readUInt32BE(1)) {
    const n = pending.readUInt32BE(1), resp = parse(pending.subarray(5, 5 + n));
    pending = pending.subarray(5 + n); got++;
    const m = parse(resp[1][0]);
    if (m[1]) { audio.push(m[1][0]); lastReply = Date.now(); }
    if (m[2]) { const s = parse(m[2][0]); console.log("status state", s[1]?.[0], "reason", s[2]?.[0] ?? "-", str(s, 3)); }
    if (m[3]) { // server asks the host to run something: refuse, never execute
      const c = parse(m[3][0]); if (!c[2]) continue;
      const method = parse(c[2][0])[1]?.[0], id = c[1]?.[0] ?? 0;
      console.log("host call method", method);
      // 1 = agent state stream: leave open. 5 = model config: empty OK. Anything else is refused.
      const end = method === 5 ? Buffer.alloc(0) : Buffer.concat([num(1, 12), len(2, "not supported by this client")]);
      if (method !== 1) stream.write(client(len(4, Buffer.concat([num(1, id), len(3, end)]))));
      else { // idle agent state: conversation_id + three CascadeRunStatus fields
        const update = Buffer.concat([len(1, cascadeId), num(3, 1), num(4, 1), num(5, 1)]);
        stream.write(client(len(4, Buffer.concat([num(1, id), len(2, len(1, update))]))));
      }
    }
    if (m[7]) { console.log("assistant:", str(parse(m[7][0]), 1)); lastReply = Date.now(); }
    if (m[8]) { const u = parse(m[8][0]); if (!u[3]?.[0]) console.log("user:", str(u, 1)); }
    if (m[10]) timingMs = Math.max(timingMs, parse(m[10][0])[2]?.[0] ?? 0);
  }
});

function finish() {
  clearInterval(timer); stream.end();
  const out = Buffer.concat(audio);
  console.log(`messages=${got} audio_bytes=${out.length} audio_timing_ms=${timingMs}`);
  if (out.length) {
    const rate = 24000, h = Buffer.alloc(44);
    h.write("RIFF"); h.writeUInt32LE(36 + out.length, 4); h.write("WAVEfmt ", 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20);
    h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
    h.write("data", 36); h.writeUInt32LE(out.length, 40); fs.writeFileSync(outWav, Buffer.concat([h, out]));
    console.log("wrote", outWav);
  }
  setTimeout(() => process.exit(0), 1500);
}
stream.on("close", () => { if (timer) finish(); process.exit(0); });
stream.on("error", (e) => console.log("stream error", e.message));

// Setup: cascade_id, sample_rate_hertz, sends_user_transcript, language_server_version, call_id
stream.write(client(len(1, Buffer.concat([
  len(1, cascadeId), num(3, 16000), num(6, 1), len(9, "2.43.0"), len(15, crypto.randomBytes(13).toString("hex").toUpperCase()),
]))));
const started = Date.now();
timer = setInterval(() => { // real-time mic: 1280 bytes every 40 ms, silence after the clip
  let chunk = mic.subarray(off, off + 1280); off += 1280;
  if (chunk.length < 1280) chunk = Buffer.concat([chunk, Buffer.alloc(1280 - chunk.length)]);
  stream.write(client(Buffer.concat([num(7, ++seq), len(2, chunk)])));
  const quiet = lastReply && off > mic.length && Date.now() - lastReply > 4000;
  if (quiet || Date.now() - started > 30000) { finish(); timer = null; }
}, 40);
