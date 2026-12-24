// pi extension: the only tools a voice request can use. All read-only.
import { execFile } from "node:child_process";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const MAX_BYTES = 20_000;

const run = (file, args) => new Promise((resolve) => {
  execFile(file, args, { timeout: 10_000, maxBuffer: 1024 * 1024 }, (error, stdout) => resolve(error ? "unavailable" : stdout));
});

// Resolve inside the workspace, following symlinks, so nothing outside is reachable.
export async function insideWorkspace(requested, workspace = process.env.VOICE_WORKSPACE) {
  if (!workspace) throw new Error("No voice workspace configured");
  const root = await realpath(workspace);
  const target = await realpath(path.resolve(root, requested || "."));
  if (target !== root && !target.startsWith(root + path.sep)) throw new Error("Outside the voice workspace");
  return target;
}

async function systemInfo() {
  const gb = (n) => `${(n / 1024 ** 3).toFixed(1)} GB`;
  const [top, disk, processes] = await Promise.all([
    process.platform === "darwin" ? run("/usr/bin/top", ["-l", "1", "-n", "0"]) : run("top", ["-bn1"]),
    run("df", ["-h", "/"]),
    process.platform === "darwin" ? run("ps", ["-Areo", "pcpu,pmem,comm"]) : run("ps", ["-eo", "pcpu,pmem,comm", "--sort=-pcpu"]),
  ]);
  return [
    `CPU: ${os.cpus()[0]?.model}, ${os.cpus().length} cores, load ${os.loadavg().map((n) => n.toFixed(2)).join(" ")}`,
    `Memory: ${gb(os.totalmem())} total, ${gb(os.freemem())} free`,
    top.split("\n").slice(0, 8).join("\n"),
    disk,
    "Busiest processes:",
    processes.split("\n").slice(0, 8).join("\n"),
  ].join("\n");
}

const reply = (text) => ({ content: [{ type: "text", text }], details: {} });

// The voice agent's model comes from the local 9router, not from ~/.pi's providers.
function register9router(pi) {
  const id = process.env.VOICE_PI_MODEL;
  if (!id) return;
  pi.registerProvider("9router-local", {
    baseUrl: process.env.VOICE_9ROUTER_URL,
    // Loopback needs no key unless "require API key" is on in the dashboard.
    apiKey: process.env.VOICE_9ROUTER_KEY || "local",
    api: "openai-completions",
    models: [{
      id, name: id, reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200000, maxTokens: 4096,
    }],
  });
}

export default function registerVoiceTools(pi) {
  register9router(pi);
  pi.registerTool({
    name: "system_info",
    label: "System info",
    description: "CPU, memory, disk and busiest processes of this computer",
    parameters: { type: "object", properties: {} },
    execute: async () => reply(await systemInfo()),
  });
  pi.registerTool({
    name: "list_files",
    label: "List files",
    description: "List a folder inside the voice workspace",
    parameters: { type: "object", properties: { path: { type: "string" } } },
    execute: async (_id, params) => {
      const entries = await readdir(await insideWorkspace(params.path), { withFileTypes: true });
      return reply(entries.map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).join("\n") || "(empty)");
    },
  });
  pi.registerTool({
    name: "read_text_file",
    label: "Read file",
    description: "Read a text file inside the voice workspace",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    execute: async (_id, params) => {
      const file = await insideWorkspace(params.path);
      if (!(await stat(file)).isFile()) throw new Error("Not a file");
      return reply((await readFile(file)).subarray(0, MAX_BYTES).toString("utf8"));
    },
  });
}
