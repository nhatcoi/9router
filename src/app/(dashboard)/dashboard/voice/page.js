"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Card, Input, Select } from "@/shared/components";
import { HARNESSES } from "@/lib/voice/harnessList.js";

const MIC_RATE = 16000;
const OUTPUT_RATE = 24000;
const HARNESS_KEY = "voice-harness";
const PERSONA_KEY = "voice-persona";

const STATUS = {
  idle: { label: "Not connected", dot: "bg-black/20 dark:bg-white/20" },
  connecting: { label: "Connecting…", dot: "bg-amber-500 animate-pulse" },
  priming: { label: "Setting persona… wait a moment.", dot: "bg-amber-500 animate-pulse" },
  live: { label: "Listening. Interrupt any time.", dot: "bg-green-500" },
};

function decodePcm(base64) {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const samples = new Int16Array(bytes.buffer, 0, bytes.length >> 1);
  return Float32Array.from(samples, (s) => s / 0x8000);
}

/** Microphone loudness from 0 to 1, for the meter. */
function loudness(buffer) {
  const samples = new Int16Array(buffer);
  let sum = 0;
  for (const s of samples) sum += (s / 0x8000) ** 2;
  return Math.min(1, Math.sqrt(sum / (samples.length || 1)) * 6);
}

// Assistant deltas extend the open bubble, even when an agent card landed after it.
function addLine(lines, role, text, interim) {
  let i = lines.length - 1;
  while (role === "assistant" && i >= 0 && lines[i].role === "task") i--;
  const line = lines[i];
  const open = role === "assistant" || Boolean(interim);
  if (line && line.role === role && line.open) {
    const next = { role, open, text: role === "assistant" ? line.text + text : text };
    return [...lines.slice(0, i), next, ...lines.slice(i + 1)];
  }
  return [...lines, { role, text, open }];
}

// Answers come back in the order the requests were made.
function addResult(lines, result) {
  const i = lines.findIndex((l) => l.role === "task" && l.result === null);
  if (i === -1) return lines;
  return [...lines.slice(0, i), { ...lines[i], result }, ...lines.slice(i + 1)];
}

function Line({ line, running }) {
  if (line.role === "task") {
    const waiting = line.result === null;
    return (
      <div className="self-start w-full max-w-[85%] rounded-xl border border-black/10 px-3 py-2 text-sm dark:border-white/10">
        <p className="flex items-center gap-2 text-xs font-semibold text-text-muted">
          <span aria-hidden="true" className={`material-symbols-outlined text-[16px] ${waiting && running ? "animate-spin" : ""}`}>
            {waiting ? "progress_activity" : "smart_toy"}
          </span>
          {line.harness} · {line.text}
        </p>
        <p className="mt-1 whitespace-pre-wrap">{line.result ?? (running ? "Working…" : "Stopped before finishing.")}</p>
      </div>
    );
  }
  const mine = line.role === "user";
  return (
    <p className={`max-w-[85%] rounded-2xl px-3.5 py-2 text-sm ${mine ? "self-end bg-primary/10" : "self-start bg-black/5 dark:bg-white/5"} ${mine && line.open ? "opacity-60" : ""}`}>
      {line.text}
    </p>
  );
}

export default function VoicePage() {
  const [state, setState] = useState("idle");
  const [error, setError] = useState("");
  const [lines, setLines] = useState([]);
  const [harness, setHarness] = useState("none");
  const [persona, setPersona] = useState({ name: "", style: "" });
  const [muted, setMuted] = useState(false);
  const [level, setLevel] = useState(0);
  const call = useRef(null);
  const scroller = useRef(null);

  const hangUp = useCallback(() => {
    const c = call.current;
    if (!c) return;
    call.current = null;
    c.abort.abort();
    c.media?.getTracks().forEach((t) => t.stop());
    c.input?.close().catch(() => {});
    c.output?.close().catch(() => {});
    setState("idle");
    setMuted(false);
    setLevel(0);
  }, []);

  useEffect(() => hangUp, [hangUp]);
  useEffect(() => {
    const saved = localStorage.getItem(HARNESS_KEY);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- storage is only readable after mount
    if (HARNESSES.some((h) => h.id === saved)) setHarness(saved);
    try {
      const kept = JSON.parse(localStorage.getItem(PERSONA_KEY));
      if (kept) setPersona({ name: String(kept.name || ""), style: String(kept.style || "") });
    } catch { /* nothing usable stored */ }
  }, []);
  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
  }, [lines]);

  const choose = (id) => {
    setHarness(id);
    localStorage.setItem(HARNESS_KEY, id);
  };

  const editPersona = (field, value) => {
    const next = { ...persona, [field]: value };
    setPersona(next);
    localStorage.setItem(PERSONA_KEY, JSON.stringify(next));
  };

  const toggleMute = () => {
    call.current?.media?.getAudioTracks().forEach((t) => { t.enabled = muted; });
    setMuted(!muted);
  };

  const start = async () => {
    setError("");
    setLines([]);
    setState("connecting");
    const chosen = harness;
    const c = { abort: new AbortController(), playing: new Set(), playAt: 0, sending: Promise.resolve() };
    call.current = c;
    try {
      c.media = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
      c.input = new AudioContext({ sampleRate: MIC_RATE });
      c.output = new AudioContext({ sampleRate: OUTPUT_RATE });
      await c.input.audioWorklet.addModule("/voice-capture-worklet.js");

      const response = await fetch("/api/voice/session", {
        method: "POST", signal: c.abort.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ harness: chosen, persona }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.error || `Could not start the call (${response.status})`);
      }

      const listen = (id) => {
        const node = new AudioWorkletNode(c.input, "voice-capture");
        node.port.onmessage = ({ data }) => {
          setLevel(loudness(data));
          // One request at a time keeps the audio in order.
          c.sending = c.sending.then(() => fetch(`/api/voice/session/${id}/audio`, {
            method: "POST", body: data, signal: c.abort.signal,
            headers: { "Content-Type": "application/octet-stream" },
          })).catch(() => {});
        };
        c.input.createMediaStreamSource(c.media).connect(node);
        setState((s) => (s === "live" ? s : "priming"));
      };

      const stopPlayback = () => {
        c.playing.forEach((source) => source.stop());
        c.playing.clear();
        c.playAt = 0;
      };

      const play = (samples) => {
        if (!samples.length) return;
        const buffer = c.output.createBuffer(1, samples.length, OUTPUT_RATE);
        buffer.copyToChannel(samples, 0);
        const source = c.output.createBufferSource();
        source.buffer = buffer;
        source.connect(c.output.destination);
        c.playAt = Math.max(c.playAt, c.output.currentTime + 0.05);
        source.start(c.playAt);
        c.playAt += buffer.duration;
        c.playing.add(source);
        source.onended = () => c.playing.delete(source);
      };

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let pending = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        pending += decoder.decode(value, { stream: true });
        const blocks = pending.split("\n\n");
        pending = blocks.pop();
        for (const block of blocks) {
          const event = JSON.parse(block.slice(6));
          if (event.type === "session") listen(event.id);
          else if (event.type === "ready") setState("live");
          else if (event.type === "audio") play(decodePcm(event.data));
          else if (event.type === "clear") stopPlayback();
          else if (event.type === "user") setLines((l) => addLine(l, "user", event.text, event.interim));
          else if (event.type === "assistant") setLines((l) => addLine(l, "assistant", event.text));
          else if (event.type === "task") setLines((l) => [...l, { role: "task", harness: chosen, text: event.text, result: null }]);
          else if (event.type === "result") setLines((l) => addResult(l, event.text));
          else if (event.type === "end" && event.error) setError(event.error);
        }
      }
    } catch (e) {
      if (!c.abort.signal.aborted) setError(e.message);
    }
    if (call.current === c) hangUp();
  };

  const idle = state === "idle";
  const selected = HARNESSES.find((h) => h.id === harness);

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-4">
      <Card>
        <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold">Voice</h2>
            <p className="flex items-center gap-2 text-sm text-text-muted">
              <span aria-hidden="true" className={`size-2 rounded-full ${STATUS[state].dot}`} />
              {muted ? "Microphone muted" : STATUS[state].label}
            </p>
          </div>
          <Select
            label="Harness"
            className="w-full sm:w-56"
            options={HARNESSES.map((h) => ({ value: h.id, label: h.name }))}
            value={harness}
            onChange={(e) => choose(e.target.value)}
            disabled={!idle}
          />
        </div>
        <p className="mb-3 text-xs text-text-muted">{selected?.description}</p>
        <div className="mb-3 grid gap-3 sm:grid-cols-[1fr_2fr]">
          <Input label="Assistant name" placeholder="Bin Bin" maxLength={30} value={persona.name} disabled={!idle} onChange={(e) => editPersona("name", e.target.value)} />
          <Input label="How it should talk (optional)" placeholder="Xưng mình, gọi bạn, trả lời ngắn." maxLength={200} value={persona.style} disabled={!idle} onChange={(e) => editPersona("style", e.target.value)} />
        </div>
        {error && <p role="alert" className="mb-3 text-sm text-red-500">{error}</p>}

        <div ref={scroller} aria-live="polite" className="flex h-[52vh] flex-col gap-2 overflow-y-auto">
          {lines.length === 0 && (
            <div className="m-auto text-center text-sm text-text-muted">
              <span aria-hidden="true" className="material-symbols-outlined text-[40px]">mic</span>
              <p className="mt-2">{idle ? "Press Start and talk." : "Say something."}</p>
              {harness !== "none" && <p className="mt-1">Try: “Check this computer&apos;s CPU.”</p>}
            </div>
          )}
          {lines.map((line, i) => <Line key={i} line={line} running={!idle} />)}
        </div>

        <div className="mt-4 flex items-center gap-3 border-t border-black/5 pt-3 dark:border-white/10">
          {idle ? (
            <Button icon="mic" size="lg" onClick={start}>Start</Button>
          ) : (
            <>
              <Button icon="close" size="lg" variant="danger" onClick={hangUp}>{state === "connecting" ? "Cancel" : "End"}</Button>
              <Button icon={muted ? "mic_off" : "mic"} size="lg" variant="outline" onClick={toggleMute} disabled={state !== "live"} aria-pressed={muted}>
                {muted ? "Unmute" : "Mute"}
              </Button>
            </>
          )}
          <div aria-hidden="true" className="h-1.5 flex-1 overflow-hidden rounded-full bg-black/5 dark:bg-white/10">
            <div className="h-full rounded-full bg-green-500 transition-[width] duration-100" style={{ width: `${idle || muted ? 0 : level * 100}%` }} />
          </div>
          {idle && lines.length > 0 && <Button icon="delete" variant="ghost" onClick={() => setLines([])}>Clear</Button>}
        </div>
      </Card>
    </div>
  );
}
