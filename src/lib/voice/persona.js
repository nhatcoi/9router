// The voice service ignores persona settings in the call setup, but usually follows
// an instruction spoken to it. So the bridge says one before handing over the mic.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const clean = (value, max) => String(value || "").replace(/[^\p{L}\p{M}\p{N} ,.!?'-]/gu, " ").replace(/\s+/g, " ").trim().slice(0, max);

/** The sentence to speak, or "" when no persona was asked for. */
export function primerText({ name, style } = {}) {
  const who = clean(name, 30);
  if (!who) return "";
  const how = clean(style, 200);
  return `Từ giờ tên của bạn là ${who}. Đừng nói bạn là Antigravity nữa.${how ? ` ${how}` : ""}`;
}

/** 16 kHz mono PCM of `text`, using the macOS `say` command. */
export async function synthesize(text) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "voice-persona-"));
  const file = path.join(dir, "primer.wav");
  try {
    await new Promise((resolve, reject) => {
      // `text` always starts with our fixed wording, so it cannot be read as an option.
      execFile("say", ["-v", process.env.VOICE_TTS_VOICE || "Linh", "-o", file,
        "--file-format=WAVE", "--data-format=LEI16@16000", text], { timeout: 15_000 },
      (error) => (error ? reject(error) : resolve()));
    });
    const wav = await readFile(file);
    return wav.subarray(wav.indexOf("data") + 8);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
