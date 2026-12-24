// Live voice calls against Antigravity's StreamVoice RPC, one HTTP/2 stream each.
import http2 from "node:http2";
import { randomBytes, randomUUID } from "node:crypto";
import { getProviderConnections } from "@/lib/db/index.js";
import { checkAndRefreshToken } from "@/sse/services/tokenRefresh.js";
import { ANTIGRAVITY_AICODE_SCOPE } from "open-sse/providers/registry/antigravity.js";
import {
  METHOD_AGENT_STATE_STREAM, METHOD_CANCEL, METHOD_SEND_USER_MESSAGE, MIC_FRAME_BYTES,
  agentStateFrame, createFrameReader, decodeServerMessage, decodeUserMessage, hostCallReply,
  micFrame, readDelegation, setupFrame, unaryOkReply,
} from "./protocol.js";
import { createHarness } from "./harnesses.js";
import { primerText, synthesize } from "./persona.js";

const HOST = "https://aicode.googleapis.com";
const PATH = "/google.gca.aicode.v1alpha.JetskiRemoteAgentProxyService/StreamVoice";
const USER_AGENT = "antigravity/hub/2.43.0 (aidev_client; os_type=darwin; arch=arm64) grpc-go/1.87.0";

const MAX_SESSIONS = 2;
const IDLE_MS = 15_000;          // no microphone audio: the tab is gone
const MAX_CALL_MS = 10 * 60_000;
const PRIMER_QUIET_MS = 3000;    // the persona reply is over
const PRIMER_MAX_MS = 25_000;

// Route files are bundled separately, so the registry lives on globalThis.
const sessions = (globalThis.__voiceSessions ||= new Map());

export class VoiceError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}

async function getAccessToken() {
  const connections = await getProviderConnections({ provider: "antigravity", isActive: true });
  const connection = connections.find((c) => String(c.scope || "").split(/\s+/).includes(ANTIGRAVITY_AICODE_SCOPE));
  if (!connection) {
    throw new VoiceError("No active Antigravity account has the voice permission. Sign in to Antigravity again on the Providers page.", 409);
  }
  const fresh = await checkAndRefreshToken("antigravity", { ...connection, connectionId: connection.id });
  if (!fresh?.accessToken) throw new VoiceError("Could not get an Antigravity access token", 401);
  return fresh.accessToken;
}

/**
 * Open a call. `onEvent` receives decoded server events and finally {type:"end"}.
 * @returns {Promise<{id: string, close: () => void}>}
 */
export async function startVoiceSession(onEvent, { harness = "none", persona } = {}) {
  if (sessions.size >= MAX_SESSIONS) throw new VoiceError("Too many voice calls are already open", 429);
  const accessToken = await getAccessToken();
  const primer = primerText(persona);
  const primerPcm = primer ? await synthesize(primer).catch(() => null) : null;
  const id = randomUUID();
  const cascadeId = randomUUID();

  const connection = http2.connect(HOST);
  const stream = connection.request({
    ":method": "POST",
    ":path": PATH,
    "content-type": "application/grpc",
    te: "trailers",
    authorization: `Bearer ${accessToken}`,
    "user-agent": USER_AGENT,
  });

  let ended = false;
  let seq = 0;
  let leftover = Buffer.alloc(0);
  let idleTimer = null;
  let lifeTimer = null;

  const agent = createHarness(harness, { sessionId: id });
  const steps = [];
  let stateCallId = null;
  const pushState = (from, running) => {
    if (ended || stateCallId === null) return;
    stream.write(agentStateFrame({ callId: stateCallId, cascadeId, steps, from, running }));
  };
  const delegate = (request) => {
    const task = decodeUserMessage(request);
    if (!task) return;
    const { prompt, spoken } = readDelegation(task);
    onEvent({ type: "task", text: spoken });
    steps.push({ role: "user", text: task });
    pushState(steps.length - 1, true);
    agent.run(prompt, (answer) => {
      if (ended) return;
      onEvent({ type: "result", text: answer });
      steps.push({ role: "assistant", text: answer });
      pushState(steps.length - 1, agent.busy());
    });
  };
  const hostCall = ({ method, callId, request }) => {
    if (agent && method === METHOD_SEND_USER_MESSAGE) {
      unaryOkReply(callId).forEach((frame) => stream.write(frame));
      return priming ? undefined : delegate(request);
    }
    if (agent && method === METHOD_CANCEL) {
      agent.cancel();
      unaryOkReply(callId).forEach((frame) => stream.write(frame));
      return pushState(steps.length, false);
    }
    stream.write(hostCallReply(method, callId, cascadeId));
    if (method === METHOD_AGENT_STATE_STREAM) {
      stateCallId = callId;
      if (steps.length) pushState(0, Boolean(agent?.busy()));
    }
  };

  // While the persona is being spoken, the caller hears nothing and the mic is dropped.
  let priming = Boolean(primerPcm);
  let primerTimer = null;
  let quietTimer = null;
  let primerDeadline = null;
  const sendAudio = (pcm) => {
    let data = Buffer.concat([leftover, pcm]);
    while (data.length >= MIC_FRAME_BYTES) {
      stream.write(micFrame(++seq, data.subarray(0, MIC_FRAME_BYTES)));
      data = data.subarray(MIC_FRAME_BYTES);
    }
    leftover = data;
  };
  const stopPriming = () => {
    clearInterval(primerTimer);
    clearTimeout(quietTimer);
    clearTimeout(primerDeadline);
  };
  const finishPriming = () => {
    if (!priming || ended) return;
    priming = false;
    stopPriming();
    onEvent({ type: "ready" });
  };
  const startPriming = () => {
    let offset = 0;
    const silence = Buffer.alloc(MIC_FRAME_BYTES);
    // Real time, then silence so the service hears the sentence end.
    primerTimer = setInterval(() => {
      if (ended) return;
      sendAudio(offset < primerPcm.length ? primerPcm.subarray(offset, offset + MIC_FRAME_BYTES) : silence);
      offset += MIC_FRAME_BYTES;
    }, 40);
    primerDeadline = setTimeout(finishPriming, PRIMER_MAX_MS);
  };

  const end = (error) => {
    if (ended) return;
    ended = true;
    agent?.cancel();
    stopPriming();
    clearTimeout(idleTimer);
    clearTimeout(lifeTimer);
    sessions.delete(id);
    stream.close();
    connection.close();
    onEvent({ type: "end", error: error || null });
  };
  const armIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => end("No microphone audio received"), IDLE_MS);
  };
  const grpcStatus = (headers) => {
    const code = headers["grpc-status"];
    if (code === undefined || Number(code) === 0) return;
    end(`Voice service error ${code}: ${decodeURIComponent(headers["grpc-message"] || "")}`);
  };

  connection.on("error", () => end("Could not reach the voice service"));
  stream.on("error", () => end("Voice stream failed"));
  stream.on("response", (headers) => {
    if (headers[":status"] !== 200) end(`Voice service returned HTTP ${headers[":status"]}`);
    else grpcStatus(headers);
  });
  stream.on("trailers", grpcStatus);
  stream.on("close", () => end());
  stream.on("data", createFrameReader((body) => {
    let event;
    try {
      event = decodeServerMessage(body);
    } catch {
      return end("Unreadable reply from the voice service");
    }
    if (!event || ended) return;
    if (event.type === "hostCall") return hostCall(event);
    if (!priming) return onEvent(event);
    if (event.type === "assistant" || (event.type === "audio" && quietTimer)) {
      clearTimeout(quietTimer);
      quietTimer = setTimeout(finishPriming, PRIMER_QUIET_MS);
    }
  }));

  stream.write(setupFrame({
    cascadeId,
    callId: randomBytes(13).toString("hex").toUpperCase(),
  }));
  armIdle();
  if (priming) startPriming();
  else queueMicrotask(() => onEvent({ type: "ready" }));
  lifeTimer = setTimeout(() => end("Call time limit reached"), MAX_CALL_MS);

  sessions.set(id, {
    pushAudio(pcm) {
      if (ended) return;
      armIdle();
      if (!priming) sendAudio(pcm);
    },
  });

  return { id, close: () => end() };
}

export function getVoiceSession(id) {
  return sessions.get(id) || null;
}
