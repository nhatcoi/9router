// Wire format of Antigravity's StreamVoice RPC (gRPC + protobuf), hand-encoded for
// the few fields used here. Observed on app 2.43.0; an app update can break it.
export const MIC_SAMPLE_RATE = 16000;
export const OUTPUT_SAMPLE_RATE = 24000;
export const MIC_FRAME_BYTES = 1280; // 40 ms of 16-bit mono PCM

// Server-to-host calls (exa.remote_agent_proxy_pb.LanguageServerCall.Method).
export const METHOD_AGENT_STATE_STREAM = 1;
export const METHOD_SEND_USER_MESSAGE = 2;
export const METHOD_CANCEL = 3;
const METHOD_MODEL_CONFIG = 5;
const GRPC_UNIMPLEMENTED = 12;

function varint(value) {
  const out = [];
  let v = BigInt(value);
  do {
    const byte = Number(v & 127n);
    v >>= 7n;
    out.push(v ? byte | 128 : byte);
  } while (v);
  return Buffer.from(out);
}

const num = (field, value) => Buffer.concat([varint(field * 8), varint(value)]);

function len(field, value) {
  const body = Buffer.from(value);
  return Buffer.concat([varint(field * 8 + 2), varint(body.length), body]);
}

// StreamVoiceRequest { message = 1 } inside a 5-byte gRPC frame.
function clientFrame(message) {
  const body = len(1, message);
  const header = Buffer.alloc(5);
  header.writeUInt32BE(body.length, 1);
  return Buffer.concat([header, body]);
}

export function parseMessage(buf) {
  const out = {};
  let i = 0;
  const read = () => {
    let r = 0n, shift = 0n, byte;
    do {
      if (i >= buf.length) throw new Error("truncated protobuf");
      byte = buf[i++];
      r |= BigInt(byte & 127) << shift;
      shift += 7n;
    } while (byte & 128);
    return Number(r);
  };
  while (i < buf.length) {
    const key = read();
    const field = Math.floor(key / 8);
    const wire = key & 7;
    let value;
    if (wire === 0) value = read();
    else if (wire === 2) {
      const size = read();
      value = buf.subarray(i, i + size);
      i += size;
    } else if (wire === 1) { i += 8; continue; }
    else if (wire === 5) { i += 4; continue; }
    else throw new Error(`unsupported wire type ${wire}`);
    (out[field] ||= []).push(value);
  }
  return out;
}

const text = (message, field) => message[field]?.[0]?.toString("utf8") ?? "";

export function setupFrame({ cascadeId, callId }) {
  return clientFrame(len(1, Buffer.concat([
    len(1, cascadeId),
    num(3, MIC_SAMPLE_RATE),
    num(6, 1), // send the user's transcript back
    len(9, "2.43.0"),
    len(15, callId),
  ])));
}

export function micFrame(seq, pcm) {
  return clientFrame(Buffer.concat([num(7, seq), len(2, pcm)]));
}

/**
 * Answer a server-to-host call. This client is a microphone and a speaker only:
 * it reports an idle agent and refuses everything else, so nothing the model says
 * can read files or run commands on this machine.
 */
export function hostCallReply(method, callId, cascadeId) {
  const reply = (body) => clientFrame(len(4, Buffer.concat([num(1, callId), body])));
  if (method === METHOD_AGENT_STATE_STREAM) {
    const update = Buffer.concat([len(1, cascadeId), num(3, 1), num(4, 1), num(5, 1)]);
    return reply(len(2, len(1, update))); // stream stays open
  }
  if (method === METHOD_MODEL_CONFIG) return reply(len(3, Buffer.alloc(0)));
  return reply(len(3, Buffer.concat([num(1, GRPC_UNIMPLEMENTED), len(2, "not supported by this client")])));
}

const hostReply = (callId, body) => clientFrame(len(4, Buffer.concat([num(1, callId), body])));

/** Acknowledge a unary host call: empty response, then OK. */
export function unaryOkReply(callId) {
  return [hostReply(callId, len(2, Buffer.alloc(0))), hostReply(callId, len(3, Buffer.alloc(0)))];
}

/** Text of a language_server SendUserCascadeMessageRequest (items = 2, TextOrScopeItem.text = 1). */
export function decodeUserMessage(request) {
  return (parseMessage(request)[2] || []).map((item) => text(parseMessage(item), 1)).join("\n").trim();
}

/**
 * The voice model wraps a delegated request in its own instructions for Antigravity's
 * agent. Keep the conversation part for our agent, and the last spoken line for display.
 */
export function readDelegation(message) {
  const context = message.match(/<talker_agent_context>([\s\S]*?)<\/talker_agent_context>/)?.[1]?.trim();
  if (!context) return { prompt: message, spoken: message };
  const said = [...context.matchAll(/\] user: "(.*)"/g)];
  return { prompt: context, spoken: said.at(-1)?.[1] || context };
}

const STEP_USER_INPUT = 14;
const STEP_PLANNER_RESPONSE = 15;
const STEP_DONE = 3;
const RUN_IDLE = 1;
const RUN_RUNNING = 2;

function stepBytes({ role, text: body }, index) {
  const payload = role === "user"
    ? len(19, Buffer.concat([len(2, body), len(3, len(1, body))]))
    : len(20, Buffer.concat([len(1, body), len(6, `step-${index}`), len(8, body)]));
  return Buffer.concat([num(1, role === "user" ? STEP_USER_INPUT : STEP_PLANNER_RESPONSE), num(4, STEP_DONE), payload]);
}

/**
 * Push trajectory steps back on the open agent state stream; the voice model reads
 * the answer from the planner response. `steps` is the whole list, `from` the first new one.
 */
export function agentStateFrame({ callId, cascadeId, steps, from, running }) {
  const status = running ? RUN_RUNNING : RUN_IDLE;
  const fresh = steps.slice(from);
  const stepsUpdate = Buffer.concat([
    ...(fresh.length ? [len(1, Buffer.concat(fresh.map((_, i) => varint(from + i))))] : []),
    ...fresh.map((step, i) => len(2, stepBytes(step, from + i))),
    num(3, steps.length),
  ]);
  const trajectory = Buffer.concat([len(1, stepsUpdate), num(6, status), num(10, running ? 0 : 1)]);
  const update = Buffer.concat([
    len(1, cascadeId), len(2, cascadeId), num(3, status), num(4, status), num(5, status),
    len(7, trajectory), num(18, running ? 0 : 1),
  ]);
  return hostReply(callId, len(2, len(1, update)));
}

/** StreamVoiceResponse bytes -> one event object, or null when not used here. */
export function decodeServerMessage(body) {
  const outer = parseMessage(body);
  if (!outer[1]) return null;
  const msg = parseMessage(outer[1][0]);
  if (msg[1]) return { type: "audio", pcm: msg[1][0] };
  if (msg[2]) {
    const status = parseMessage(msg[2][0]);
    return { type: "status", state: status[1]?.[0] ?? 0, failureReason: status[2]?.[0] ?? 0, message: text(status, 3) };
  }
  if (msg[3]) {
    const call = parseMessage(msg[3][0]);
    if (!call[2]) return null; // cancel
    const start = parseMessage(call[2][0]);
    return { type: "hostCall", callId: call[1]?.[0] ?? 0, method: start[1]?.[0] ?? 0, request: start[2]?.[0] ?? Buffer.alloc(0) };
  }
  if (msg[7]) return { type: "assistant", text: text(parseMessage(msg[7][0]), 1) };
  if (msg[8]) {
    const speech = parseMessage(msg[8][0]);
    return { type: "user", text: text(speech, 1), interim: Boolean(speech[3]?.[0]) };
  }
  if (msg[9]) return { type: "clear" };
  return null;
}

/** Split a byte stream into gRPC message bodies. */
export function createFrameReader(onMessage) {
  let pending = Buffer.alloc(0);
  return (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 5 && pending.length >= 5 + pending.readUInt32BE(1)) {
      const size = pending.readUInt32BE(1);
      const body = pending.subarray(5, 5 + size);
      pending = pending.subarray(5 + size);
      onMessage(body);
    }
  };
}
