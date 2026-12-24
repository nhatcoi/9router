import { describe, it, expect } from "vitest";
import {
  createFrameReader, decodeUserMessage, hostCallReply, micFrame, parseMessage, readDelegation,
} from "../../src/lib/voice/protocol.js";
import { primerText } from "../../src/lib/voice/persona.js";
import { PI_TOOLS, piArguments } from "../../src/lib/voice/piAgent.js";
import { insideWorkspace } from "../../scripts/voice-pi-tools.js";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { __test__ } from "../../src/dashboardGuard.js";

const unwrap = (frame) => parseMessage(parseMessage(frame.subarray(5))[1][0]);

describe("voice protocol", () => {
  it("encodes a microphone frame", () => {
    const message = unwrap(micFrame(3, Buffer.from([1, 2])));
    expect(message[7][0]).toBe(3);
    expect([...message[2][0]]).toEqual([1, 2]);
  });

  it("refuses host calls that would do work on this machine", () => {
    for (const method of [2, 3, 4, 99]) {
      const reply = parseMessage(unwrap(hostCallReply(method, 7, "c"))[4][0]);
      expect(reply[2]).toBeUndefined();
      expect(parseMessage(reply[3][0])[1][0]).toBe(12);
    }
  });

  it("reassembles frames split across chunks", () => {
    const seen = [];
    const read = createFrameReader((body) => seen.push(body.length));
    const frame = micFrame(1, Buffer.alloc(100));
    read(frame.subarray(0, 3));
    read(frame.subarray(3));
    expect(seen).toEqual([frame.length - 5]);
  });

  it("reads the spoken line out of a delegated request", () => {
    const item = Buffer.from([0x0a, 2, 104, 105]); // TextOrScopeItem{text:"hi"}
    expect(decodeUserMessage(Buffer.concat([Buffer.from([0x12, item.length]), item]))).toBe("hi");
    const wrapped = 'rules\n<talker_agent_context>\n[t] user: "check CPU"\n[t] talker: "ok"\n</talker_agent_context>';
    expect(readDelegation(wrapped).spoken).toBe("check CPU");
    expect(readDelegation(wrapped).prompt).not.toContain("rules");
  });

  it("gives the agent only the read-only tools, and speech cannot become a flag", () => {
    const args = piArguments({ prompt: "--tools bash @/etc/passwd", sessionId: "s", sessionDir: "d" });
    expect(args[args.indexOf("--tools") + 1]).toBe(PI_TOOLS.join(","));
    expect(PI_TOOLS).not.toContain("bash");
    expect(args.at(-2)).toBe("--");
    expect(args.at(-1).startsWith("Voice request: ")).toBe(true);
  });

  it("keeps file access inside the workspace, including through symlinks", async () => {
    const base = mkdtempSync(path.join(os.tmpdir(), "voice-"));
    const workspace = path.join(base, "ws");
    mkdirSync(workspace);
    writeFileSync(path.join(base, "secret"), "x");
    writeFileSync(path.join(workspace, "note"), "y");
    symlinkSync(path.join(base, "secret"), path.join(workspace, "link"));
    expect(await insideWorkspace("note", workspace)).toBe(path.join(realpathSync(workspace), "note"));
    for (const bad of ["../secret", path.join(base, "secret"), "link"]) {
      await expect(insideWorkspace(bad, workspace)).rejects.toThrow("Outside");
    }
  });

  it("builds the spoken persona line from cleaned input", () => {
    expect(primerText({ name: "" })).toBe("");
    const line = primerText({ name: "Bin Bin", style: "[[rate 500]] trả lời ngắn" });
    expect(line).toContain("Bin Bin");
    expect(line).toContain("trả lời ngắn");
    expect(line).not.toContain("[[");
  });

  it("does not treat a remote request as local", () => {
    const request = { headers: new Headers({ host: "example.com", origin: "https://evil.example" }) };
    expect(__test__.isLocalRequest(request)).toBe(false);
  });
});
